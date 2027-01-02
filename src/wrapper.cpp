// every C call here is non-blocking: JS drives io_context.poll() via lt_session_tick(), no Asyncify

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <limits>
#include <memory>
#include <string>
#include <utility>
#include <vector>
#include <unordered_map>
#include <unordered_set>

#ifdef __EMSCRIPTEN__
// strong override for emscripten's weak stub, which returns -ENOPROTOOPT and makes Asio refuse to write
extern "C" int __syscall_setsockopt(int /*fd*/, int /*level*/, int /*optname*/,
                                    int /*optval*/, int /*optlen*/, int /*dummy*/) {
  return 0;
}
#endif

#include "libtorrent/session.hpp"
#include "libtorrent/session_params.hpp"
#include "libtorrent/settings_pack.hpp"
#include "libtorrent/torrent_handle.hpp"
#include "libtorrent/add_torrent_params.hpp"
#include "libtorrent/magnet_uri.hpp"
#include "libtorrent/alert_types.hpp"
#include "libtorrent/alert.hpp"
#include "libtorrent/torrent_status.hpp"
#include "libtorrent/torrent_info.hpp"
#include "libtorrent/error_code.hpp"
#include "libtorrent/sha1_hash.hpp"
#include "libtorrent/hex.hpp"
#include "libtorrent/info_hash.hpp"
#include "libtorrent/file_storage.hpp"
#include "libtorrent/torrent_flags.hpp"
#include "libtorrent/download_priority.hpp"
#include "libtorrent/write_resume_data.hpp"
#include "libtorrent/read_resume_data.hpp"
#include "libtorrent/session_handle.hpp"
#include "libtorrent/torrent.hpp"
// torrent.hpp only forward-declares peer_connection, and lt_torrent_cancel_piece_requests reaches
// into each peer's download and request queues, so the definition has to come in explicitly
#include "libtorrent/peer_connection.hpp"
#include "libtorrent/torrent_peer.hpp"
#include "libtorrent/piece_block.hpp"
#include "libtorrent/piece_picker.hpp"
#include "libtorrent/aux_/utp_stream.hpp"
#include "libtorrent/aux_/escape_string.hpp"
#include "libtorrent/aux_/session_impl.hpp"
#include "libtorrent/bdecode.hpp"
#include "libtorrent/bencode.hpp"
#include "libtorrent/string_util.hpp"
#include "libtorrent/announce_entry.hpp"
#include "libtorrent/parse_url.hpp"
#include "libtorrent/performance_counters.hpp"
#include "libtorrent/kademlia/dht_tracker.hpp"
#include <boost/asio/post.hpp>

#include "disk_io.hpp"

static bool g_log_enabled = false;

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define LT_API extern "C" EMSCRIPTEN_KEEPALIVE
#define LT_LOG(msg) do { if (g_log_enabled) emscripten_log(EM_LOG_CONSOLE, "%s", msg); } while (0)
#else
#define LT_API extern "C"
#define LT_LOG(msg) ((void)0)
#endif

LT_API void lt_set_log(int on) { g_log_enabled = on != 0; }

namespace {

struct torrent_geometry {
  std::int32_t num_pieces = 0;
  std::int32_t num_files = 0;
};

struct session_state {
  std::unique_ptr<lt::io_context> ioc;
  std::unique_ptr<lt::session> ses;

  std::unordered_map<std::uint32_t, lt::torrent_handle> handles;
  std::unordered_map<std::string, std::uint32_t> hash_ids;
  // the hash_ids key of every remove posted and not yet run, once per remove
  std::unordered_multiset<std::string> removing;
  // piece and file counts, cached when the torrent-ready record is built. Every synchronous
  // libtorrent getter (torrent_file(), get_piece_priorities()) sync_calls an io_context that only
  // runs when JS ticks, so it would deadlock here: a bounds check has to read this, never the handle.
  std::unordered_map<std::uint32_t, torrent_geometry> geometry;
  // The ws and wss trackers each torrent names, in its own order. libtorrent takes none from a
  // magnet or a .torrent (is_valid_tracker_url), so they are kept here for whoever announces to
  // them, and written to resume data under RESUME_WS_TRACKERS, which libtorrent does not read.
  std::unordered_map<std::uint32_t, std::vector<std::string>> ws_trackers;
  // Every address lt_torrent_add_channel_peer named inside 100.64.0.0/10: the ones
  // Session.addPeerStream made up. The range alone does not tell a stream peer, since an ordinary
  // one can dial in from a carrier's network that uses it.
  std::unordered_set<std::uint32_t> stream_peers;
  std::uint32_t next_handle_id = 1;

  // the peers lt_session_cut_utp_peers disconnected, until lt_session_redial_cut_peers
  struct cut_peer { std::weak_ptr<lt::torrent> t; lt::address a; lt::torrent_peer* peer; };
  std::vector<cut_peer> cut;
};

constexpr char const* RESUME_WS_TRACKERS = "ws-trackers";

session_state* g_session = nullptr;

// wire format JS drains, per record: u32 type (alert::type()), u32 payload size, payload bytes
struct alert_buffer {
  std::vector<std::uint8_t> data;
  void put_u32(std::uint32_t v) {
    auto p = reinterpret_cast<std::uint8_t const*>(&v);
    data.insert(data.end(), p, p + 4);
  }
  void put_bytes(void const* src, std::size_t n) {
    auto p = static_cast<std::uint8_t const*>(src);
    data.insert(data.end(), p, p + n);
  }
};

alert_buffer g_pending_alerts;

// stable id for an info-hash: add_* and the later add_torrent_alert MUST resolve to the same id
std::uint32_t id_for_hash(lt::sha1_hash const& key) {
  if (!g_session) return 0;
  auto const k = key.to_string();
  auto it = g_session->hash_ids.find(k);
  if (it != g_session->hash_ids.end()) return it->second;
  auto id = g_session->next_handle_id++;
  g_session->hash_ids.emplace(k, id);
  return id;
}

std::uint32_t register_handle(lt::torrent_handle h) {
  if (!h.is_valid()) return 0;
  auto const id = id_for_hash(h.info_hashes().get_best());
  g_session->handles[id] = std::move(h);
  return id;
}

lt::torrent_handle* lookup_handle(std::uint32_t id) {
  auto it = g_session->handles.find(id);
  return it == g_session->handles.end() ? nullptr : &it->second;
}

// the hash_ids key an add gave out with this id, or null when no add did
std::string const* key_of(std::uint32_t id) {
  auto const& ids = g_session->hash_ids;
  auto const it = std::find_if(ids.begin(), ids.end(), [id](auto const& e) { return e.second == id; });
  return it == ids.end() ? nullptr : &it->first;
}

// On the io_context only: from JS, find_torrent is a sync_call that would deadlock.
lt::torrent_handle find_by_key(std::string const& key) {
  return g_session->ses->native_handle()->find_torrent_handle(lt::info_hash_t(lt::sha1_hash(key.data())));
}

// Runs `fn` on the torrent the id names, on the io_context and in order behind the adds and commands
// asked before it, so a command holds from the add that gave the id out, before the alert pass has
// registered its handle. A torrent gone by then is left alone. -1 only for an id no add gave out.
// The handle's calls dispatch, so `fn` runs them inline: one hop, like a call made on a registered
// handle, which keeps it in order with those (a file priority then the piece priorities it resets).
template <class Fn> int on_torrent(std::uint32_t id, Fn fn) {
  if (!g_session) return -1;
  auto const* key = key_of(id);
  if (!key) return -1;
  boost::asio::post(*g_session->ioc, [key = *key, fn = std::move(fn)] {
    auto const h = find_by_key(key);
    if (h.is_valid()) fn(h);
  });
  return 0;
}

// null until the torrent-ready record has been built for this handle
torrent_geometry const* geometry_for(std::uint32_t id) {
  auto it = g_session->geometry.find(id);
  return it == g_session->geometry.end() ? nullptr : &it->second;
}

// record ids avoid real libtorrent alert ids (5/41/45/67/68) and the 0xFFFFFFFx diagnostic sentinels; all ints little-endian
constexpr std::uint32_t REC_TORRENT_READY = 0xF0000001u;
constexpr std::uint32_t REC_STATE_UPDATE  = 0xF0000002u;
constexpr std::uint32_t REC_RESUME_DATA   = 0xF0000004u;
constexpr std::uint32_t REC_PEERS         = 0xF0000005u;
constexpr std::uint32_t REC_TRACKERS      = 0xF0000006u;

// info_hashes()/get_best() read m_torrent directly, so unlike the other getters this does not sync_call
std::uint32_t handle_id_for_hash(lt::sha1_hash const& key) {
  if (!g_session) return 0;
  for (auto const& [id, h] : g_session->handles)
    if (h.is_valid() && h.info_hashes().get_best() == key) return id;
  return 0;
}

void put_record(std::uint32_t type, std::vector<std::uint8_t> const& payload) {
  g_pending_alerts.put_u32(type);
  g_pending_alerts.put_u32(static_cast<std::uint32_t>(payload.size()));
  g_pending_alerts.put_bytes(payload.data(), payload.size());
}

// returns false ONLY when the handle isn't registered yet (caller re-queues); true also covers undeliverable, which must NOT be retried
bool emit_torrent_ready(std::uint32_t storage_index) {
  lt::wasm_storage_info si{};
  if (lt::wasm_disk_storage_info(storage_index, &si) != 0) return true;
  if (!si.fs || !si.fs->is_valid()) return true;
  std::uint32_t const hid = handle_id_for_hash(si.info_hash);
  if (hid == 0) return false;
  // a removed torrent's storage outlives it a while, and its hash may name a torrent added again
  auto const t = g_session->handles[hid].native_handle();
  if (!t->has_storage() || t->storage() != lt::storage_index_t{storage_index}) return true;
  auto const* fs = si.fs;
  int const nf = fs->num_files();
  g_session->geometry[hid] = torrent_geometry{fs->num_pieces(), nf};
  std::vector<std::uint8_t> p;
  auto u32 = [&](std::uint32_t v){ auto* b = reinterpret_cast<std::uint8_t*>(&v); p.insert(p.end(), b, b + 4); };
  auto i64 = [&](std::int64_t v){ auto* b = reinterpret_cast<std::uint8_t*>(&v); p.insert(p.end(), b, b + 8); };
  u32(hid);
  u32(storage_index);
  u32(static_cast<std::uint32_t>(fs->piece_length()));
  u32(static_cast<std::uint32_t>(fs->num_pieces()));
  i64(fs->total_size());
  u32(static_cast<std::uint32_t>(nf));
  for (lt::file_index_t i{0}; i < lt::file_index_t{nf}; ++i) {
    i64(fs->file_offset(i));
    i64(fs->file_size(i));
    /*
     * IS THIS A PAD FILE, which is a thing only the engine can answer.
     *
     * A v2 or hybrid torrent carries zero-filled pad files that push each real file onto a piece
     * boundary. They occupy an INDEX like any other file, so they cannot be filtered out of this
     * list without shifting every index after them and serving one file's bytes for another. The
     * caller needs them present and needs to know which they are: a pad is not the person's data,
     * so it belongs in no file list, no size total, no mirror to their folder and no zip.
     *
     * Sent as a flag rather than left to the caller to infer from the `.pad/<size>` path libtorrent
     * happens to write, because `pad_file_at` is the actual answer and a name is a guess.
     */
    p.push_back(fs->pad_file_at(i) ? 1 : 0);
    std::string const path = fs->file_path(i);
    u32(static_cast<std::uint32_t>(path.size()));
    p.insert(p.end(), path.begin(), path.end());
  }
  put_record(REC_TORRENT_READY, p);
  return true;
}

void emit_state_update(lt::state_update_alert const* sua) {
  for (auto const& st : sua->status) {
    std::uint32_t const hid = handle_id_for_hash(st.info_hashes.get_best());
    if (hid == 0) continue;
    int const nbits = st.pieces.size();
    int const nbytes = (nbits + 7) / 8;
    std::vector<std::uint8_t> p;
    auto u32 = [&](std::uint32_t v){ auto* b = reinterpret_cast<std::uint8_t*>(&v); p.insert(p.end(), b, b + 4); };
    auto i32 = [&](std::int32_t v){ auto* b = reinterpret_cast<std::uint8_t*>(&v); p.insert(p.end(), b, b + 4); };
    auto i64 = [&](std::int64_t v){ auto* b = reinterpret_cast<std::uint8_t*>(&v); p.insert(p.end(), b, b + 8); };
    auto f32 = [&](float v){ auto* b = reinterpret_cast<std::uint8_t*>(&v); p.insert(p.end(), b, b + 4); };
    u32(hid);
    i32(static_cast<std::int32_t>(st.state));
    i64(st.total_done);
    i64(st.total_wanted);
    i64(st.total_wanted_done);
    f32(st.progress);
    i32(st.download_payload_rate);
    i32(st.upload_payload_rate);
    i32(st.num_peers);
    i32(st.num_seeds);
    u32((st.flags & lt::torrent_flags::paused) ? 1u : 0u);
    // auto_managed survives an error, so errc set is a failure while auto-managed without an error is the queue
    u32((st.flags & lt::torrent_flags::auto_managed) ? 1u : 0u);
    // so a streaming caller can confirm set_sequential landed rather than assuming it
    u32((st.flags & lt::torrent_flags::sequential_download) ? 1u : 0u);
    // The whole flag word, so a UI drawing a checkbox per flag reads the torrent's real state
    // rather than remembering what it last asked for. The three booleans above are kept because
    // they already have consumers; they are decoded from this same value in the same statement, so
    // they cannot disagree with it.
    u32(static_cast<std::uint32_t>(static_cast<std::uint64_t>(st.flags) & 0xFFFFFFFFull));

    /**
     * The accounting a torrent client puts on its details pane.
     *
     * `all_time_*` are the ones that answer "how much have I moved for this torrent", across every
     * session, and they survive a restart only because they ride the resume data. `total_*` are
     * this session alone, which is why both are sent: a ratio computed from the session figures is
     * wrong for anything that has ever been restarted.
     *
     * `num_complete` and `num_incomplete` are the SWARM's counts from the tracker, as distinct from
     * `num_seeds`/`num_peers` above, which are what we are connected to. Both are -1 until a
     * tracker has answered, and -1 has to reach JS intact rather than being clamped to 0.
     */
    i64(st.all_time_download);
    i64(st.all_time_upload);
    i64(st.total_download);
    i64(st.total_upload);
    i64(st.total_payload_download);
    i64(st.total_payload_upload);
    // hash failures plus bytes that arrived after we already had them: "wasted" in every client
    i64(st.total_failed_bytes + st.total_redundant_bytes);
    i32(st.num_complete);
    i32(st.num_incomplete);
    i32(st.num_connections);
    i32(st.connections_limit);
    i32(st.num_pieces);
    // fractional availability: how many complete copies the connected swarm adds up to
    f32(st.distributed_copies);
    // seconds, as libtorrent counts them: active includes the tail after finishing. Its seeding_duration would be 0
    // for a torrent with a piece left out
    i32(static_cast<std::int32_t>(st.active_duration.count()));
    i32(static_cast<std::int32_t>(st.finished_duration.count()));
    // unix seconds, 0 when it has not happened
    i64(static_cast<std::int64_t>(st.added_time));
    i64(static_cast<std::int64_t>(st.completed_time));
    i64(static_cast<std::int64_t>(st.last_seen_complete));
    u32(st.has_incoming ? 1u : 0u);
    {
      std::string const sp = st.save_path;
      u32(static_cast<std::uint32_t>(sp.size()));
      p.insert(p.end(), sp.begin(), sp.end());
    }
    i32(static_cast<std::int32_t>(static_cast<int>(st.queue_position)));
    i32(st.errc ? st.errc.value() : 0);
    std::string const err = st.errc ? st.errc.message() : std::string();
    u32(static_cast<std::uint32_t>(err.size()));
    p.insert(p.end(), err.begin(), err.end());
    u32(static_cast<std::uint32_t>(nbits));
    u32(static_cast<std::uint32_t>(nbytes));
    std::size_t const base = p.size();
    p.resize(base + static_cast<std::size_t>(nbytes), 0);
    // MSB-first within each byte (bit 0 → 0x80 of byte 0) to match webtorrent + ripple's downloaded-ranges.ts
    for (int i = 0; i < nbits; ++i)
      if (st.pieces.get_bit(i)) p[base + static_cast<std::size_t>(i / 8)] |= static_cast<std::uint8_t>(0x80u >> (i & 7));
    put_record(REC_STATE_UPDATE, p);
  }
}

// 100.64.0.0/10, the range Session.addPeerStream (src/index.ts) takes its made-up addresses from.
// The same range is tested in src/library_fkn.js and src/index.ts.
bool is_stream_address(lt::address const& a) {
  return a.is_v4() && (a.to_v4().to_uint() & 0xFFC00000u) == 0x64400000u;
}

// A stream peer's address means nothing after its stream closes, and libtorrent saves every peer it
// connected to. Loaded back, the stale entry is dialled and refused, which stamps it, and a new
// stream given that address then waits out min_reconnect_time: measured 55.7 s against 0.2 s.
void drop_stream_peers(lt::add_torrent_params& p) {
  auto const stream = [](lt::tcp::endpoint const& ep) {
    return ep.address().is_v4() && g_session->stream_peers.count(ep.address().to_v4().to_uint()) != 0;
  };
  p.peers.erase(std::remove_if(p.peers.begin(), p.peers.end(), stream), p.peers.end());
  p.banned_peers.erase(std::remove_if(p.banned_peers.begin(), p.banned_peers.end(), stream), p.banned_peers.end());
}

// What is_valid_tracker_url asks of a url, for the two schemes it leaves out. No control character
// and no space, so a newline can stand between two of them.
bool is_ws_tracker(std::string const& url) {
  if (!lt::string_begins_no_case("ws://", url.c_str()) && !lt::string_begins_no_case("wss://", url.c_str())) return false;
  return std::none_of(url.begin(), url.end(), [](char const c) {
    auto const u = static_cast<unsigned char>(c);
    return u <= 0x20 || u == 0x7f;
  });
}

void keep_ws_tracker(std::uint32_t id, lt::string_view url) {
  std::string u = url.to_string();
  lt::ltrim(u);
  if (!is_ws_tracker(u)) return;
  auto& kept = g_session->ws_trackers[id];
  if (std::find(kept.begin(), kept.end(), u) == kept.end()) kept.push_back(std::move(u));
}

// A magnet link's tr and tr.<number> values, split the way parse_magnet_uri splits them. The
// link has already passed it, so it starts with "magnet:?".
void keep_magnet_ws_trackers(std::uint32_t id, lt::string_view sv) {
  sv = sv.substr(8);
  while (!sv.empty()) {
    lt::string_view name, value, stripped, number;
    std::tie(name, sv) = lt::split_string(sv, '=');
    std::tie(value, sv) = lt::split_string(sv, '&');
    std::tie(stripped, number) = lt::split_string(name, '.');
    if (std::all_of(number.begin(), number.end(), [](char const c) { return lt::is_digit(c); })) name = stripped;
    if (!lt::string_equal_no_case(name, "tr")) continue;
    lt::error_code ec;
    std::string const url = lt::unescape_string(value, ec);
    if (!ec) keep_ws_tracker(id, url);
  }
}

// A .torrent's announce and announce-list.
void keep_torrent_ws_trackers(std::uint32_t id, lt::span<char const> buf) {
  lt::error_code ec;
  lt::bdecode_node const torrent = lt::bdecode(buf, ec);
  if (ec || torrent.type() != lt::bdecode_node::dict_t) return;
  keep_ws_tracker(id, torrent.dict_find_string_value("announce"));
  lt::bdecode_node const tiers = torrent.dict_find_list("announce-list");
  for (int i = 0; tiers && i < tiers.list_size(); ++i) {
    lt::bdecode_node const tier = tiers.list_at(i);
    if (tier.type() != lt::bdecode_node::list_t) continue;
    for (int j = 0; j < tier.list_size(); ++j) keep_ws_tracker(id, tier.list_string_value_at(j));
  }
}

void emit_resume_data(lt::save_resume_data_alert* a) {
  std::uint32_t const hid = handle_id_for_hash(a->params.info_hashes.get_best());
  if (hid == 0) return;
  drop_stream_peers(a->params);
  lt::entry resume = lt::write_resume_data(a->params);
  auto const kept = g_session->ws_trackers.find(hid);
  if (kept != g_session->ws_trackers.end()) {
    auto& list = resume[RESUME_WS_TRACKERS].list();
    for (auto const& url : kept->second) list.emplace_back(url);
  }
  std::vector<char> buf;
  lt::bencode(std::back_inserter(buf), resume);
  std::vector<std::uint8_t> p;
  auto u32 = [&](std::uint32_t v){ auto* b = reinterpret_cast<std::uint8_t*>(&v); p.insert(p.end(), b, b + 4); };
  u32(hid);
  p.insert(p.end(), buf.begin(), buf.end());
  put_record(REC_RESUME_DATA, p);
}

// endpoint as one length-prefixed string, so v4 and v6 need no separate encoding on the JS side
std::string endpoint_string(lt::tcp::endpoint const& ep) {
  // the error_code overload is deprecated and gone in this boost; this one throws only on a
  // scope-id formatting failure, which cannot happen for an endpoint asio itself produced
  std::string const addr = ep.address().to_string();
  return (ep.address().is_v6() ? "[" + addr + "]:" : addr + ":") + std::to_string(ep.port());
}

/**
 * The connected peers, as the panel that shows them needs them.
 *
 * peer_info carries about sixty fields and almost all of them are for tuning libtorrent rather than
 * for telling a person what is going on, so this takes the ones a torrent client actually puts on
 * screen: who, over what, how fast, how much, and how much of the torrent they have.
 *
 * `flags` and `source` ship as raw bit fields rather than as decoded booleans. They are libtorrent's
 * own stable constants, JS names them from the same numbers, and adding a flag later then costs
 * nothing on this side.
 */
void emit_peers(lt::peer_info_alert const* a) {
  std::uint32_t const hid = handle_id_for_hash(a->handle.info_hashes().get_best());
  if (hid == 0) return;
  std::vector<std::uint8_t> p;
  auto u32 = [&](std::uint32_t v){ auto* b = reinterpret_cast<std::uint8_t*>(&v); p.insert(p.end(), b, b + 4); };
  auto i32 = [&](std::int32_t v){ auto* b = reinterpret_cast<std::uint8_t*>(&v); p.insert(p.end(), b, b + 4); };
  auto i64 = [&](std::int64_t v){ auto* b = reinterpret_cast<std::uint8_t*>(&v); p.insert(p.end(), b, b + 8); };
  auto str = [&](std::string const& s) {
    u32(static_cast<std::uint32_t>(s.size()));
    p.insert(p.end(), s.begin(), s.end());
  };
  u32(hid);
  u32(static_cast<std::uint32_t>(a->peer_info.size()));
  for (auto const& pi : a->peer_info) {
    str(endpoint_string(pi.ip));
    // already UTF-8 per peer_info.hpp:84, and arbitrary: it is whatever the remote client called itself
    str(pi.client);
    u32(static_cast<std::uint32_t>(pi.flags));
    u32(static_cast<std::uint32_t>(pi.source));
    // libtorrent 2.x stores connection_type as a bitfield_flag (0_bit=1, 1_bit=2, 2_bit=4),
    // while PeerInfo.connectionType exposes 0 standard bittorrent, 1 web seed, 2 http seed.
    std::uint32_t const conn_type =
      pi.connection_type == lt::peer_info::web_seed ? 1u
      : pi.connection_type == lt::peer_info::http_seed ? 2u
      : 0u;
    u32(conn_type);
    i32(pi.down_speed);
    i32(pi.up_speed);
    i32(pi.payload_down_speed);
    i32(pi.payload_up_speed);
    i64(pi.total_download);
    i64(pi.total_upload);
    // parts per million, not the float next to it: an integer crosses the boundary exactly
    i32(pi.progress_ppm);
    i32(pi.rtt);
    i32(pi.num_pieces);
    i32(pi.download_queue_length);
    i32(pi.failcount);
  }
  put_record(REC_PEERS, p);
}

/**
 * The trackers, flattened from libtorrent's two-level shape.
 *
 * An announce_entry holds one URL and then a list of endpoints under it, one per local interface,
 * and each endpoint holds its state per info-hash protocol (v1 and v2 announce separately). A user
 * looking at a tracker list wants one row per tracker, so this collapses that: the row carries the
 * URL and tier, and the status reported is the healthiest endpoint's, since a tracker reachable
 * over any interface is a tracker that works.
 *
 * Only the protocols the torrent has count. libtorrent never announces the other one, so its slot
 * keeps zero failures and would make every tracker of a v1-only or v2-only torrent read as working.
 */
void emit_trackers(lt::tracker_list_alert const* a) {
  lt::info_hash_t const hashes = a->handle.info_hashes();
  std::uint32_t const hid = handle_id_for_hash(hashes.get_best());
  if (hid == 0) return;
  std::vector<std::uint8_t> p;
  auto u32 = [&](std::uint32_t v){ auto* b = reinterpret_cast<std::uint8_t*>(&v); p.insert(p.end(), b, b + 4); };
  auto i32 = [&](std::int32_t v){ auto* b = reinterpret_cast<std::uint8_t*>(&v); p.insert(p.end(), b, b + 4); };
  auto str = [&](std::string const& s) {
    u32(static_cast<std::uint32_t>(s.size()));
    p.insert(p.end(), s.begin(), s.end());
  };
  u32(hid);
  u32(static_cast<std::uint32_t>(a->trackers.size()));
  auto const now = lt::clock_type::now();
  for (auto const& t : a->trackers) {
    // Best across every endpoint and the torrent's protocol versions. `fails` is what decides: zero
    // is working, and the lowest count is the closest this tracker has come to answering.
    int best_fails = -1;
    bool updating = false;
    bool verified = t.verified;
    int complete = -1, incomplete = -1, downloaded = -1;
    std::int32_t next_in = -1;
    std::string message;
    for (auto const& ep : t.endpoints) {
      for (lt::protocol_version const v : {lt::protocol_version::V1, lt::protocol_version::V2}) {
        if (!hashes.has(v)) continue;
        auto const& ih = ep.info_hashes[v];
        if (ih.updating) updating = true;
        // A slot nobody asked has zero failures too, and a forced reannounce gives every tracker its
        // slots. `verified` is set by an answer only and never cleared, so it tells the two apart.
        bool const counts = ih.fails > 0 || t.verified;
        if (counts && (best_fails < 0 || ih.fails < best_fails)) {
          best_fails = ih.fails;
          message = ih.message.empty() && ih.last_error ? ih.last_error.message() : ih.message;
        }
        complete = std::max(complete, ih.scrape_complete);
        incomplete = std::max(incomplete, ih.scrape_incomplete);
        downloaded = std::max(downloaded, ih.scrape_downloaded);
        if (ih.next_announce > now) {
          auto const secs = static_cast<std::int32_t>(
              std::chrono::duration_cast<std::chrono::seconds>(ih.next_announce - now).count());
          if (next_in < 0 || secs < next_in) next_in = secs;
        }
      }
    }
    str(t.url);
    str(message);
    i32(t.tier);
    // -1 until the tracker has answered or failed, which is not the same as zero failures
    i32(best_fails);
    u32(updating ? 1u : 0u);
    u32(verified ? 1u : 0u);
    i32(next_in);
    i32(complete);
    i32(incomplete);
    i32(downloaded);
  }
  put_record(REC_TRACKERS, p);
}

}

// call before lt_session_create(); sockets read it at construction
LT_API void lt_set_utp_receive_buffer(std::int32_t bytes) {
  if (bytes > 0) lt::aux::utp_receive_buffer_capacity = bytes;
}

// DHT is on by default and that is what production wants: it is how a magnet with
// no live tracker finds anyone at all.
//
// A local test swarm wants it off, and not merely to be tidy. With it on the
// engine announces the fixture's infohash to the public DHT and gets real peers
// back for it, so a "local" measurement includes strangers who do not have the
// data, real network latency, and an unbounded amount of run-to-run variance.
// Measured on a two-seeder loopback swarm: one run reached metadata in 906 ms,
// the next never reached it at all.
static constexpr char const* kDhtBootstrapNodes =
  "dht.libtorrent.org:25401,router.bittorrent.com:6881,"
  "router.utorrent.com:6881,dht.transmissionbt.com:6881";

static bool g_dht_enabled = true;
LT_API void lt_set_dht(int on) {
  g_dht_enabled = on != 0;
  if (!g_session || !g_session->ses) return;
  lt::settings_pack sp;
  sp.set_bool(lt::settings_pack::enable_dht, g_dht_enabled);
  sp.set_str(lt::settings_pack::dht_bootstrap_nodes,
      g_dht_enabled ? kDhtBootstrapNodes : "");
  g_session->ses->apply_settings(std::move(sp));
}

static constexpr std::int32_t kDefaultConnectionsLimit = 500;
static std::int32_t g_connections_limit = kDefaultConnectionsLimit;
LT_API void lt_session_set_connections_limit(std::int32_t limit) {
  g_connections_limit = limit <= 0 ? kDefaultConnectionsLimit : std::clamp(limit, 10, 2000);
  if (!g_session || !g_session->ses) return;
  lt::settings_pack sp;
  sp.set_int(lt::settings_pack::connections_limit, g_connections_limit);
  g_session->ses->apply_settings(std::move(sp));
}

namespace libtorrent { namespace aux {
std::string extra_ca_pem;
int embedded_ca_cert_count = 0;
int extra_ca_cert_count = 0;
int ssl_store_cert_count = 0;
} }

// Optional extra PEM trust anchors appended to the embedded Mozilla CA bundle at session creation.
// Primarily for local HTTPS tracker tests and private CAs; pass empty/null to clear.
LT_API void lt_set_extra_ca_pem(char const* pem) {
  if (pem && pem[0] != '\0') lt::aux::extra_ca_pem.assign(pem);
  else lt::aux::extra_ca_pem.clear();
}

// Session-wide transfer ceilings, in bytes per second, 0 meaning no ceiling. These are the whole
// session's share rather than one torrent's: libtorrent enforces them through the global peer class,
// so a per-torrent limit set alongside one of these narrows that torrent further and neither
// replaces the other.
//
// Kept in statics as well as applied, because this is the one setter that is useful on both sides of
// lt_session_create(). A caller that has a stored preference wants it in force from the first byte,
// and a caller changing it from a settings screen wants it now; storing and then applying covers
// both without the caller having to know which situation it is in.
static std::int32_t g_download_rate_limit = 0;
static std::int32_t g_upload_rate_limit = 0;

// Whether a ceiling reaches peers on a private address, and it defaults to YES here, which is the
// OPPOSITE of libtorrent's own default. That inversion is deliberate and it is the difference
// between the limit working and silently not.
//
// libtorrent ships ignore_limits_on_local_network = true (settings_pack.cpp:160) and
// session_impl::start_session calls init_peer_class_filter(true), which hands 10/8,
// 172.16/12, 192.168/16, 169.254/16, 127/8, fc00::/7, fe80::/10 and ::1 the LOCAL peer class
// INSTEAD of the global one. The filter assigns rather than accumulates (ip_filter.cpp:216), so
// such a peer carries no global class at all and the session ceiling never touches it. That is a
// sound default for a desktop client on a real LAN, where the point is not to throttle a machine in
// the same building.
//
// It is the wrong default here. This engine reaches its peers through a relay and has no LAN swarm
// to protect, so the only thing the exemption can produce is a user who asked for 1 MB/s, got a peer
// on a private address, and is handed an uncapped transfer with nothing on screen to explain it.
// A ceiling that holds for most peers is a bug, not a feature.
//
// It is also what makes the ceiling measurable at all: the test swarm seeds from 127.0.0.x, so with
// libtorrent's default every rate assertion in tests/rate-limits.test.mjs measures a transfer the
// limiter was never applied to.
static bool g_limit_local_peers = true;

// Whether somebody waits for what comes next, in any torrent. Each peer then has one second of blocks on order and not three, as
// what they wait for stands behind them all, and nothing is set aside for a single peer. Otherwise one that can send a whole
// piece within 20 s gets up to 8 MiB in a row to itself, and the film's next pieces come only as fast as that one peer sends.
LT_API void lt_session_set_reading(std::int32_t reading) {
  if (!g_session || !g_session->ses) return;
  lt::settings_pack sp;
  // libtorrent's own numbers without a reader
  sp.set_int(lt::settings_pack::request_queue_time, reading ? 1 : 3);
  sp.set_int(lt::settings_pack::whole_pieces_threshold, reading ? 0 : 20);
  // safe on a live session, as below
  g_session->ses->apply_settings(std::move(sp));
}

// Negative means leave that setting alone, so any one of the three can be changed without having to
// know the others. Anything else is clamped at 0, which libtorrent reads as unlimited.
LT_API void lt_session_set_rate_limits(std::int32_t download_bps, std::int32_t upload_bps,
                                       std::int32_t limit_local_peers) {
  if (download_bps >= 0) g_download_rate_limit = download_bps;
  if (upload_bps >= 0) g_upload_rate_limit = upload_bps;
  if (limit_local_peers >= 0) g_limit_local_peers = limit_local_peers != 0;
  if (!g_session || !g_session->ses) return;
  lt::settings_pack sp;
  sp.set_int(lt::settings_pack::download_rate_limit, g_download_rate_limit);
  sp.set_int(lt::settings_pack::upload_rate_limit, g_upload_rate_limit);
  // its update callback re-runs init_peer_class_filter, so unlike most of the deprecated settings
  // this one really does take effect on a live session
  sp.set_bool(lt::settings_pack::ignore_limits_on_local_network, !g_limit_local_peers);
  // safe from JS, unlike the matching getters. apply_settings is an async_call, so it posts the pack
  // onto the io_context and returns (session_handle.cpp). torrent_handle::download_limit() and
  // session_handle::get_settings() are sync_call_ret and would block this thread waiting for a
  // context that only runs inside lt_session_tick(), which is the deadlock lt_diag_listen_port()
  // shipped with. Nothing here ever reads a limit back out of the engine for that reason.
  g_session->ses->apply_settings(std::move(sp));
}

// The port named in listen_interfaces. 6882 is a placeholder, not a real port: the shim's bind is
// asynchronous, so getsockname answers before the relay has granted anything and :0 reads back as a
// literal 0, which poisons the tracker announce. A fixed non-zero number was the only way to give
// libtorrent something announceable, at the cost of announcing a port nothing listens on.
//
// lt_set_listen_port replaces the placeholder with a port the host has already bound on the relay
// and is holding open, which is what makes the announced port true and inbound TCP reachable. The
// host learns it by binding first and passes it here, because libtorrent snapshots a listen
// socket's local_endpoint from getsockname between bind and listen (setup_listener) and
// never refreshes it, so on its own it never announces a port discovered later.
// Zero, not a placeholder number. With no reservation the interfaces string is "0.0.0.0:0", which
// announces as port 1 to trackers (make_announce_port, session_impl.cpp) and omits the BEP-10
// 'p' field entirely (bt_peer_connection.cpp guards on port != 0), so nothing is misdirected until
// the shim knows the port the udp socket was granted (lt_session_set_external_port). The
// previous 6882 was worse than useless once the relay began honouring named binds: its port space
// is shared by every client of a region, so announcing 6882 pointed trackers and PEX at whichever
// other client happened to be holding it.
static int g_listen_port = 0;
// call before lt_session_create(); read once when the settings pack is built
LT_API void lt_set_listen_port(int port) {
  if (port >= 0 && port < 65536) g_listen_port = port;
}

LT_API int lt_session_create() {
  if (g_session) return -1;

  lt::aux::embedded_ca_cert_count = 0;
  lt::aux::extra_ca_cert_count = 0;
  lt::aux::ssl_store_cert_count = 0;

  g_session = new session_state();
  g_session->ioc = std::make_unique<lt::io_context>();

  lt::settings_pack sp;
  // one listen interface is required for outgoing connects, and for the UDP socket that carries uTP and the DHT
  sp.set_str(lt::settings_pack::listen_interfaces, "0.0.0.0:" + std::to_string(g_listen_port));
  sp.set_bool(lt::settings_pack::enable_upnp, false);
  sp.set_bool(lt::settings_pack::enable_natpmp, false);
  sp.set_bool(lt::settings_pack::enable_lsd, false);
  // Keep HTTPS tracker certificate validation explicitly enabled (matches libtorrent's default; run_all_updates() already calls update_validate_https() on start).
  sp.set_bool(lt::settings_pack::validate_https_trackers, true);
  sp.set_int(lt::settings_pack::send_buffer_watermark, 5 * 1024 * 1024);
  sp.set_int(lt::settings_pack::send_buffer_low_watermark, 512 * 1024);
  sp.set_int(lt::settings_pack::send_buffer_watermark_factor, 150);
  // 5000: at 20 MiB/s and more, libtorrent's 3 s (request_queue_time) are about 4000 blocks of 16 KiB. An earlier 1500 was reached, which got peers snubbed because we could not keep them fed
  // the receive bound of a peer stream is sized from this number (STREAM_MAX_RECV_QUEUE, src/index.ts)
  sp.set_int(lt::settings_pack::max_out_request_queue, 5000);
  sp.set_int(lt::settings_pack::connections_limit, g_connections_limit);
  // the people called the moment a tracker names them, 70 of them only while somebody waits for the torrent (patch 0037)
  sp.set_int(lt::settings_pack::torrent_connect_boost, 100);
  sp.set_int(lt::settings_pack::peer_timeout, 240);
  // 30, not the old 120: a peer that stops delivering blocks it already holds is the thing that
  // strands the first pieces of a file. Measured on a well-seeded 1080p MKV, pieces 0-2 took over
  // 72 seconds to arrive while the torrent ran at 10 MB/s, so playback never started at all.
  // 30 also matches the floor patch 0004 applies to peers that have samples.
  sp.set_int(lt::settings_pack::request_timeout, 30);
  // Same failure, the other half. m_last_piece is refreshed by a fragment of ANY piece, so a peer
  // that serves other pieces while sitting on this one never trips the snub at the default 20.
  sp.set_int(lt::settings_pack::piece_timeout, 10);
  // Finish pieces already begun before opening new ones. Off by default, and libtorrent's own
  // high-performance preset turns it on. It adds prioritize_partials to the picker options even in
  // sequential mode, which runs the partial loop ahead of both sequential loops, so a half-finished
  // head piece stops losing to a fresh one further down the file.
  sp.set_bool(lt::settings_pack::prioritize_partial_pieces, true);
  // After this many seconds libtorrent takes an auto-managed torrent out of upload mode, in case the full disk that put
  // it there has room again. A storage error here pauses the torrent instead, so upload mode is only ever the caller's.
  sp.set_int(lt::settings_pack::optimistic_disk_retry, std::numeric_limits<int>::max());
  // The queue runs three downloads and five shared torrents. One that is slow for this many seconds gives up its place to
  // the next, and has to move for a minute to take it back (patch 0019). 20, not libtorrent's 60: a page's queue starts anew
  // with each visit, and with three downloads nobody shares the fourth waited a minute every time.
  sp.set_int(lt::settings_pack::auto_manage_startup, 20);
  sp.set_int(lt::settings_pack::unchoke_slots_limit, 32);
  // do not switch to peer_proportional: it rate-limits the TCP class (webseeds included), prefer_tcp leaves it uncapped
  sp.set_int(lt::settings_pack::mixed_mode_algorithm, lt::settings_pack::prefer_tcp);
  // LEDBAT target delay (ms), loosened from the default 100 because the constant relay latency otherwise reads as congestion
  sp.set_int(lt::settings_pack::utp_target_delay, 600);
  // WebTransport datagram drops arrive in bursts and are not a real-path congestion signal: soften the multiplicative cut and its cadence, keep RTOs (an RTO resets cwnd to 1 MSS) from firing on relay jitter, and let established peers survive multi-second stalls instead of reconnecting into slow start
  sp.set_int(lt::settings_pack::utp_loss_multiplier, 90);
  sp.set_int(lt::settings_pack::utp_cwnd_reduce_timer, 500);
  sp.set_int(lt::settings_pack::utp_min_timeout, 1200);
  sp.set_int(lt::settings_pack::utp_num_resends, 8);
  sp.set_int(lt::settings_pack::utp_syn_resends, 4);
  sp.set_int(lt::settings_pack::utp_gain_factor, 8000);
  // safe under -sUSE_PTHREADS=0: the bootstrap hostnames resolve through the JS DoH resolver (patch 0001: js_resolver_async -> lt_dns_complete), so libtorrent spawns no resolver thread
  sp.set_bool(lt::settings_pack::enable_dht, g_dht_enabled);
  // left empty when DHT is off so nothing resolves the bootstrap hostnames either
  sp.set_str(lt::settings_pack::dht_bootstrap_nodes,
      g_dht_enabled ? kDhtBootstrapNodes : "");
  // whatever lt_session_set_rate_limits() was last told, so a stored preference is in force before
  // the first torrent is added rather than a tick later
  sp.set_int(lt::settings_pack::download_rate_limit, g_download_rate_limit);
  sp.set_int(lt::settings_pack::upload_rate_limit, g_upload_rate_limit);
  sp.set_bool(lt::settings_pack::ignore_limits_on_local_network, !g_limit_local_peers);
  // pools MUST stay at 0 so nothing tries pthread_create
  sp.set_int(lt::settings_pack::aio_threads, 0);
  sp.set_int(lt::settings_pack::hashing_threads, 0);
  // the *_log categories (session_log, torrent_log, peer_log, dht_log, picker_log) are deliberately absent: each emits dozens of message-rich alerts per tick once a torrent is active, so pop_alerts walks an ever-growing queue and the JS thread spends most of its time draining; enable via lt_session_set_log_verbose() when actively debugging, never by default
  sp.set_int(lt::settings_pack::alert_mask,
      lt::alert_category::error
    | lt::alert_category::peer
    | lt::alert_category::port_mapping
    | lt::alert_category::storage
    | lt::alert_category::tracker
    | lt::alert_category::status
    | lt::alert_category::ip_block
    | lt::alert_category::performance_warning
    | lt::alert_category::dht
    | lt::alert_category::stats);

  lt::session_params params(sp);
  params.disk_io_constructor = lt::wasm_disk_io_constructor;

  LT_LOG("[lt] constructing session…");
  g_session->ses = std::make_unique<lt::session>(std::move(params), *g_session->ioc);
  LT_LOG("[lt] session constructed");

  // required: a thread spawn fails under -sUSE_PTHREADS=0 and session_impl::wrap() reacts by pausing the session
  g_session->ses->resume();

  return 0;
}

static bool g_in_tick = false;

// 1, ending nothing, when called from inside lt_session_tick() through a JS call the tick made (a
// storage method, for one): the tick reads the session again once that call returns.
LT_API int lt_session_destroy() {
  if (!g_session) return 0;
  if (g_in_tick) return 1;
  g_session->handles.clear();
  // libtorrent's order for a session on an io_context it does not own (session.hpp) is abort, free the
  // session, run the io_context until nothing is pending, free the proxy. What the abort leaves pending
  // cannot end within this call (a uTP socket waits out its resends, a peer its bandwidth quota), and
  // libtorrent's destructors run before it has ended free peers after their uTP sockets. So the aborted
  // session and its io_context are never freed: they go with the module instance, one per createSession.
  auto& ioc = *g_session->ioc;
  auto const drain = [&ioc] { for (int i = 0; i < 1000 && ioc.poll() > 0; ++i) {} };
  // what this file posted (a remove) runs first, while the session it reaches through is whole
  drain();
  static_cast<void>(new lt::session_proxy(g_session->ses->abort()));
  g_session->ses.reset();
  drain();
  lt::wasm_disk_end();
  static_cast<void>(g_session->ioc.release());
  g_pending_alerts.data.clear();
  delete g_session;
  g_session = nullptr;
  lt::aux::embedded_ca_cert_count = 0;
  lt::aux::extra_ca_cert_count = 0;
  lt::aux::ssl_store_cert_count = 0;
  return 0;
}

static std::int64_t g_tick_count = 0;
static std::int64_t g_total_handlers = 0;

LT_API std::int64_t lt_diag_tick_count() { return g_tick_count; }
LT_API std::int64_t lt_diag_total_handlers() { return g_total_handlers; }

#include <boost/asio/ip/tcp.hpp>
#include <boost/asio/ip/udp.hpp>
LT_API int lt_diag_open_tcp() {
  try {
    if (!g_session) return -1;
    boost::asio::ip::tcp::socket s(*g_session->ioc);
    boost::system::error_code ec;
    s.open(boost::asio::ip::tcp::v4(), ec);
    if (ec) return -ec.value();
    int fd = s.native_handle();
    s.close(ec);
    return fd;
  } catch (std::exception const& e) {
    return -9999;
  }
}

LT_API int lt_diag_open_udp() {
  try {
    if (!g_session) return -1;
    boost::asio::ip::udp::socket s(*g_session->ioc);
    boost::system::error_code ec;
    s.open(boost::asio::ip::udp::v4(), ec);
    if (ec) return -ec.value();
    int fd = s.native_handle();
    s.close(ec);
    return fd;
  } catch (std::exception const& e) {
    return -9999;
  }
}

// lt_diag_listen_port() used to live here and was removed rather than fixed. It HUNG THE ENGINE
// FOREVER: session_handle::listen_port() is a sync_call_ret, which posts onto the io_context and
// blocks until it answers, and in this single-threaded build that context only runs inside
// lt_session_tick(). Nothing called it, so the deadlock sat waiting for the first person to reach
// for it while debugging exactly the port question this file is about. The port is available in JS
// without entering wasm at all, from the reservation: see Reachability.port in src/index.ts.

LT_API int lt_diag_embedded_ca_count() { return g_session ? lt::aux::embedded_ca_cert_count : 0; }
LT_API int lt_diag_extra_ca_count() { return g_session ? lt::aux::extra_ca_cert_count : 0; }
LT_API int lt_diag_ssl_store_ca_count() { return g_session ? lt::aux::ssl_store_cert_count : 0; }

extern "C" void js_schedule_tick();

LT_API int lt_session_tick() {
  if (!g_session) return 0;
  g_in_tick = true;
  // without the guard poll() returns without servicing the select-reactor on Emscripten, wedging inbound UDP
  static auto work_guard = boost::asio::make_work_guard(g_session->ioc->get_executor());
  std::size_t ran = 0;
  try {
    auto const start = std::chrono::steady_clock::now();
    // 100 ms is deliberately generous because libtorrent runs in a dedicated Worker the renderer never sees; smaller budgets bounce control back to JS between tiny batches and cap throughput below what the network feeds us, so do not lower it
    auto const deadline = start + std::chrono::milliseconds(100);
    // poll_one, never poll: poll() also runs every handler that becomes ready while it runs, so a chain of handlers
    // each readying the next (a check whose storage answers every read at once) held one tick for its whole length.
    // What is still ready at the deadline stays queued, and the cut schedules the next tick itself: the fallback
    // timer's tick (Session.tick) ignores the return value.
    while (true) {
      std::size_t const n = g_session->ioc->poll_one();
      ran += n;
      if (n == 0) break;
      if (std::chrono::steady_clock::now() > deadline) { js_schedule_tick(); break; }
    }
    g_total_handlers += static_cast<std::int64_t>(ran);
    ++g_tick_count;
    static auto window_start = start;
    static std::int64_t window_tick_us = 0;
    static std::int64_t window_ticks = 0;
    static std::int64_t window_handlers = 0;
    auto const tick_end = std::chrono::steady_clock::now();
    window_tick_us += std::chrono::duration_cast<std::chrono::microseconds>(tick_end - start).count();
    window_ticks++;
    window_handlers += static_cast<std::int64_t>(ran);
    auto const since_window = std::chrono::duration_cast<std::chrono::seconds>(tick_end - window_start).count();
    if (since_window >= 1) {
      LT_LOG((std::string("[tick] ticks/s=") + std::to_string(window_ticks)
        + " handlers/s=" + std::to_string(window_handlers)
        + " busy_ms=" + std::to_string(window_tick_us / 1000)
        + " avg_us/tick=" + std::to_string(window_ticks ? window_tick_us / window_ticks : 0)
      ).c_str());
      window_start = tick_end;
      window_tick_us = 0;
      window_ticks = 0;
      window_handlers = 0;
    }
  } catch (std::system_error const& e) {
    std::string m = std::string("tick syserr: ") + e.what()
      + " | code=" + std::to_string(e.code().value())
      + " | category=" + e.code().category().name();
    g_pending_alerts.put_u32(0xFFFFFFFFu);
    g_pending_alerts.put_u32(static_cast<std::uint32_t>(m.size()));
    g_pending_alerts.put_bytes(m.data(), m.size());
  } catch (std::exception const& e) {
    std::string m = std::string("tick exc: ") + e.what();
    g_pending_alerts.put_u32(0xFFFFFFFEu);
    g_pending_alerts.put_u32(static_cast<std::uint32_t>(m.size()));
    g_pending_alerts.put_bytes(m.data(), m.size());
  }
  g_session->ioc->restart();
  g_in_tick = false;
  return static_cast<int>(ran);
}

LT_API void lt_session_pump_alerts() {
  if (!g_session) return;
  std::vector<lt::alert*> alerts;
  g_session->ses->pop_alerts(&alerts);

  for (auto* a : alerts) {
    if (auto* sua = lt::alert_cast<lt::state_update_alert>(a)) { emit_state_update(sua); continue; }
    if (auto* srda = lt::alert_cast<lt::save_resume_data_alert>(a)) { emit_resume_data(srda); continue; }
    if (lt::alert_cast<lt::save_resume_data_failed_alert>(a)) { continue; }
    // both are replies to an explicit post_*, so they arrive only while a caller is asking; their
    // message() is a bare count and would otherwise flood the text alert stream once per poll
    if (auto* pia = lt::alert_cast<lt::peer_info_alert>(a)) { emit_peers(pia); continue; }
    if (auto* tla = lt::alert_cast<lt::tracker_list_alert>(a)) { emit_trackers(tla); continue; }

    std::string msg = a->message();
    g_pending_alerts.put_u32(static_cast<std::uint32_t>(a->type()));
    g_pending_alerts.put_u32(static_cast<std::uint32_t>(msg.size()));
    g_pending_alerts.put_bytes(msg.data(), msg.size());

    // a torrent with a remove asked for stays out: aborted once the remove ran, and still
    // listed in `removing` while it waits for its tick
    if (auto* ata = lt::alert_cast<lt::add_torrent_alert>(a)) {
      auto const t = ata->handle.native_handle();
      if (t && !t->is_aborted() && !g_session->removing.count(t->info_hash().get_best().to_string()))
        register_handle(ata->handle);
    }
  }

  // must run AFTER the loop above, so a handle registered from add_torrent_alert resolves by info-hash
  std::uint32_t ready[32];
  std::vector<std::uint32_t> deferred;
  for (int n; (n = lt::wasm_disk_take_ready(ready, 32)) > 0; )
    for (int i = 0; i < n; ++i)
      if (!emit_torrent_ready(ready[i])) deferred.push_back(ready[i]);
  for (auto s : deferred) lt::wasm_disk_requeue_ready(s);
}

LT_API std::uint32_t lt_alerts_size() {
  return static_cast<std::uint32_t>(g_pending_alerts.data.size());
}

LT_API std::uint8_t const* lt_alerts_data() {
  return g_pending_alerts.data.data();
}

LT_API void lt_alerts_clear() {
  g_pending_alerts.data.clear();
}

// the add MUST stay async: the sync add_torrent is a sync_call on an io_context only JS ticks, so it deadlocks
LT_API int lt_session_add_magnet(char const* magnet, char const* save_path) {
  if (!g_session || !magnet) return -1;
  lt::error_code ec;
  lt::add_torrent_params atp = lt::parse_magnet_uri(magnet, ec);
  if (ec) return -2;
  atp.save_path = save_path ? save_path : ".";
  auto const id = id_for_hash(atp.info_hashes.get_best());
  keep_magnet_ws_trackers(id, magnet);
  g_session->ses->async_add_torrent(std::move(atp));
  return static_cast<int>(id);
}

LT_API int lt_session_add_torrent_file(
    std::uint8_t const* buf, std::uint32_t len, char const* save_path) {
  if (!g_session || !buf || !len) return -1;
  lt::error_code ec;
  auto ti = std::make_shared<lt::torrent_info>(
      reinterpret_cast<char const*>(buf), static_cast<int>(len), ec);
  if (ec) return -2;
  lt::add_torrent_params atp;
  atp.ti = std::move(ti);
  atp.save_path = save_path ? save_path : ".";
  auto const id = id_for_hash(atp.ti->info_hashes().get_best());
  keep_torrent_ws_trackers(id, {reinterpret_cast<char const*>(buf), static_cast<std::ptrdiff_t>(len)});
  g_session->ses->async_add_torrent(std::move(atp));
  return static_cast<int>(id);
}

// -1 only for an id no add gave out. Posted as on_torrent posts, and its own, as `removing` must
// let go of the key whether or not the torrent is still there.
LT_API int lt_session_remove_torrent_ex(std::uint32_t id, int delete_files) {
  if (!g_session) return -1;
  auto const* key = key_of(id);
  if (!key) return -1;
  lt::remove_flags_t const flags = delete_files ? lt::session_handle::delete_files : lt::remove_flags_t{};
  g_session->removing.insert(*key);
  boost::asio::post(*g_session->ioc, [key = *key, flags] {
    g_session->ses->native_handle()->remove_torrent(find_by_key(key), flags);
    g_session->removing.erase(g_session->removing.find(key));
  });
  g_session->handles.erase(id);
  g_session->geometry.erase(id);
  g_session->ws_trackers.erase(id);
  return 0;
}

// order matters: unset auto_managed first or the queue logic auto-resumes it
LT_API int lt_torrent_pause(std::uint32_t id) {
  return on_torrent(id, [](lt::torrent_handle const& h) {
    h.unset_flags(lt::torrent_flags::auto_managed);
    h.pause();
  });
}

LT_API int lt_torrent_resume(std::uint32_t id) {
  return on_torrent(id, [](lt::torrent_handle const& h) {
    h.set_flags(lt::torrent_flags::auto_managed);
    h.resume();
  });
}

// should_check_files only schedules the hash pass for a torrent that is neither paused nor errored, hence the resume first
LT_API int lt_torrent_force_recheck(std::uint32_t id) {
  return on_torrent(id, [](lt::torrent_handle const& h) {
    h.set_flags(lt::torrent_flags::auto_managed);
    h.resume();
    h.force_recheck();
  });
}

LT_API int lt_torrent_save_resume_data(std::uint32_t id) {
  return on_torrent(id, [](lt::torrent_handle const& h) { h.save_resume_data(lt::torrent_handle::save_info_dict); });
}

// no_verify_files makes libtorrent TRUST the resume have-bitmask against the files on disk: no recheck, no re-download
LT_API int lt_session_add_torrent_with_resume(
    std::uint8_t const* buf, std::uint32_t len, char const* save_path) {
  if (!g_session || !buf || !len) return -1;
  lt::error_code ec;
  lt::bdecode_node const rd = lt::bdecode(
      {reinterpret_cast<char const*>(buf), static_cast<std::ptrdiff_t>(len)}, ec);
  if (ec) return -2;
  lt::add_torrent_params atp = lt::read_resume_data(rd, ec);
  if (ec) return -2;
  if (save_path && *save_path) atp.save_path = save_path;
  // Through 0.3.37 the disk layer went by the names in the .torrent, so a file that libtorrent renames, as another has its
  // name, is not where it is looked for now. Trusted, it would be shared as zeros.
  if (atp.renamed_files.empty() || rd.dict_find_string_value("libtorrent-version") == lt::version_str)
    atp.flags |= lt::torrent_flags::no_verify_files;
  auto const hid = id_for_hash(atp.info_hashes.get_best());
  lt::bdecode_node const kept = rd.dict_find_list(RESUME_WS_TRACKERS);
  for (int i = 0; kept && i < kept.list_size(); ++i) keep_ws_tracker(hid, kept.list_string_value_at(i));
  g_session->ses->async_add_torrent(std::move(atp));
  return static_cast<int>(hid);
}

// never call h->status() instead: every synchronous libtorrent getter sync_calls an io_context that only runs when JS ticks
LT_API int lt_torrent_post_status(std::uint32_t id) {
  return on_torrent(id, [](lt::torrent_handle const& h) { h.post_status(); });
}

/**
 * Ask for the peer list. The answer arrives as a REC_PEERS record on the alert stream.
 *
 * Async for the same reason status is, and it is not a preference: `h->get_peer_info()` is a
 * sync_call on an io_context that only runs inside lt_session_tick(), so calling it from JS blocks
 * the thread that would have to tick for it to return. That deadlock is not hypothetical here,
 * lt_diag_listen_port() shipped with exactly it and hung forever.
 */
LT_API int lt_torrent_post_peers(std::uint32_t id) {
  return on_torrent(id, [](lt::torrent_handle const& h) { h.post_peer_info(); });
}

// see lt_torrent_post_peers: h->trackers() is a sync_call and would deadlock the same way
LT_API int lt_torrent_post_trackers(std::uint32_t id) {
  return on_torrent(id, [](lt::torrent_handle const& h) { h.post_trackers(); });
}

// One tracker for a torrent, running or not, taken as an add takes one from a magnet or a .torrent:
// an http, https or udp url goes to libtorrent at tier 0, so at the end of the first tier (a magnet
// gives each tracker a tier of its own), and a ws or wss one joins the list lt_torrent_ws_trackers
// keeps. A url the torrent already has changes nothing.
// -1 for an id no add gave out, -2 for a url that is none of those.
// A ws url is kept on the io_context, behind a remove asked before it, and not while a remove asked
// after it is pending: a re-add of the torrent gets the same id, and would inherit the url.
LT_API int lt_torrent_add_tracker(std::uint32_t id, char const* url) {
  if (!g_session || !url) return -1;
  auto const* key = key_of(id);
  if (!key) return -1;
  std::string const u = url;
  if (is_ws_tracker(u)) {
    return on_torrent(id, [id, u, key = *key](lt::torrent_handle const&) {
      if (!g_session->removing.count(key)) keep_ws_tracker(id, u);
    });
  }
  if (!lt::is_valid_tracker_url(u)) return -2;
  return on_torrent(id, [u](lt::torrent_handle const& h) { h.add_tracker(lt::announce_entry(u)); });
}

// How many connected peers have each piece, one uint16 a piece (65535 at most) into `out`, for up to
// `count` pieces. Answers how many it wrote: 0 when libtorrent keeps no count, which is for a torrent
// with every piece (it drops its picker) or one still checking, and -1 before the torrent-ready
// record. Reads the torrent itself, between ticks: torrent_handle::piece_availability() is a
// sync_call and would never return.
LT_API int lt_torrent_piece_availability(std::uint32_t id, std::uint16_t* out, std::uint32_t count) {
  if (!g_session || !out || !geometry_for(id)) return -1;
  auto* h = lookup_handle(id);
  if (!h || !h->is_valid()) return -1;
  auto t = h->native_handle();
  if (!t) return -1;
  lt::aux::vector<int, lt::piece_index_t> avail;
  t->piece_availability(avail);
  std::uint32_t n = 0;
  for (int const a : avail) {
    if (n == count) break;
    out[n++] = static_cast<std::uint16_t>(std::min(a, 0xFFFF));
  }
  return static_cast<int>(n);
}

// The DHT's node count, every listen socket's routing table summed: the figure a torrent client
// shows. 0 while the DHT is off. Counted here rather than read from the session's counters, which
// only post_session_stats refreshes.
LT_API int lt_session_dht_nodes() {
  if (!g_session) return 0;
  auto const* dht = g_session->ses->native_handle()->dht();
  if (!dht) return 0;
  lt::counters c;
  dht->update_stats_counters(c);
  return static_cast<int>(c[lt::counters::dht_nodes]);
}

/**
 * The torrent's identity, as hex. WRITES UP TO 65 BYTES into `out`: 64 hex + NUL.
 *
 * Two things were wrong here and each on its own was fatal.
 *
 * It took `ih.v2` whenever there was one, then cut the result to 40 characters with `out[40] = 0`.
 * That yielded the first 20 bytes of a SHA-256 formatted exactly like a v1 infohash: a string that
 * names no torrent, that the caller then used as the torrent's identity everywhere, and that went
 * into a `magnet:?xt=urn:btih:` link no client can resolve.
 *
 * And `to_hex` writes `size * 2` characters PLUS a NUL at `out[size * 2]`, so a 32-byte hash writes
 * 65 bytes into what callers allocated as 41: twenty-four bytes past the end of the allocation, on
 * every call for a torrent with a v2 hash.
 *
 * V1 WINS WHEREVER THERE IS ONE. A hybrid torrent has both hashes and is one torrent, so which one
 * comes back cannot depend on the caller. The v1 hash is the one every client understands and the
 * one the caller's own metainfo decoder computes, so returning it keeps the two paths agreeing about
 * which torrent this is. A v2-only torrent answers with 64 characters.
 */
LT_API int lt_torrent_infohash(std::uint32_t id, char* out) {
  if (!g_session || !out) return -1;
  auto* h = lookup_handle(id);
  if (!h || !h->is_valid()) return -1;
  auto ih = h->info_hashes();
  // to_hex NUL-terminates at the real width, so nothing here truncates
  lt::aux::to_hex(ih.has_v1() ? ih.v1.to_string() : ih.v2.to_string(), out);
  return 0;
}

/**
 * The v2 hash on its own, 64 hex + NUL, or -1 when this torrent has none.
 *
 * Separate from the call above rather than folded into it, because a hybrid has to be able to answer
 * BOTH: the v1 hash is its identity and the v2 hash still belongs in its magnet, so a v2-aware
 * client can reach the same swarm.
 */
LT_API int lt_torrent_infohash_v2(std::uint32_t id, char* out) {
  if (!g_session || !out) return -1;
  auto* h = lookup_handle(id);
  if (!h || !h->is_valid()) return -1;
  auto ih = h->info_hashes();
  if (!ih.has_v2()) return -1;
  lt::aux::to_hex(ih.v2.to_string(), out);
  return 0;
}

// The torrent's ws and wss trackers, one a line. The pointer is good until the next call.
LT_API char const* lt_torrent_ws_trackers(std::uint32_t id) {
  static std::string out;
  out.clear();
  if (!g_session) return out.c_str();
  auto const kept = g_session->ws_trackers.find(id);
  if (kept == g_session->ws_trackers.end()) return out.c_str();
  for (auto const& url : kept->second) {
    if (!out.empty()) out += '\n';
    out += url;
  }
  return out.c_str();
}

static bool is_valid_url_seed(std::string const& url) {
  if (url.empty()) return false;
  if (std::any_of(url.begin(), url.end(), [](char const c) {
    auto const u = static_cast<unsigned char>(c);
    return u <= 0x20 || u == 0x7f;
  })) return false;
  lt::error_code ec;
  auto [protocol, auth, hostname, port, path] = lt::parse_url_components(url, ec);
  (void)auth;
  (void)path;
  return !ec && (protocol == "http" || protocol == "https") && !hostname.empty()
    && (port == -1 || (port >= 1 && port <= 65535));
}

// The torrent's BEP 19 url seeds, one a line. Reads the torrent directly between ticks because
// torrent_handle::url_seeds() is a sync_call and would deadlock here. The pointer is good until
// the next call.
LT_API char const* lt_torrent_url_seeds(std::uint32_t id) {
  static std::string out;
  out.clear();
  if (!g_session) return out.c_str();
  auto* h = lookup_handle(id);
  if (!h || !h->is_valid()) return out.c_str();
  auto t = h->native_handle();
  if (!t) return out.c_str();
  for (auto const& url : t->web_seeds(lt::web_seed_entry::url_seed)) {
    if (!out.empty()) out += '\n';
    out += url;
  }
  return out.c_str();
}

// Adds one BEP 19 http or https url seed. -1 for an unknown handle or null url, -2 for an invalid url.
LT_API int lt_torrent_add_url_seed(std::uint32_t id, char const* url) {
  if (!g_session || !url) return -1;
  if (!key_of(id)) return -1;
  std::string const u = url;
  if (!is_valid_url_seed(u)) return -2;
  return on_torrent(id, [u](lt::torrent_handle const& h) { h.add_url_seed(u); });
}

// Removes one BEP 19 url seed if present. -1 for an unknown handle or null url.
LT_API int lt_torrent_remove_url_seed(std::uint32_t id, char const* url) {
  if (!g_session || !url) return -1;
  if (!key_of(id)) return -1;
  std::string const u = url;
  return on_torrent(id, [u](lt::torrent_handle const& h) { h.remove_url_seed(u); });
}

// 1 when the metadata marks the torrent private (BEP 27), 0 when it does not, -1 while there is no
// metadata to ask. It reads the torrent itself, which nothing else touches between two ticks:
// torrent_handle::torrent_file() is a sync_call and would never return.
LT_API int lt_torrent_private(std::uint32_t id) {
  if (!g_session) return -1;
  auto* h = lookup_handle(id);
  if (!h || !h->is_valid()) return -1;
  auto t = h->native_handle();
  if (!t || !t->valid_metadata()) return -1;
  return t->torrent_file().priv() ? 1 : 0;
}

// set_sequential_download() is ABI-v1-only; the modern path is set/unset_flags(sequential_download)
// `from` is the piece the walk in file order begins at: it goes on to the end, and then to what is missing before.
LT_API int lt_torrent_set_sequential(std::uint32_t id, int on, std::int32_t from) {
  return on_torrent(id, [on, from](lt::torrent_handle const& h) {
    if (on) h.set_flags(lt::torrent_flags::sequential_download);
    else    h.unset_flags(lt::torrent_flags::sequential_download);
    // posted, as the priorities written before it are: those make the picker
    boost::asio::post(*g_session->ioc, [t = h.native_handle(), from] {
      if (t && t->has_picker()) t->picker().set_sequential_start(lt::piece_index_t{from});
    });
  });
}

/**
 * Set and clear torrent flags in one call: `mask` names the bits to touch, `flags` their new value.
 *
 * A mask rather than a pair of set/unset calls because these are read-modify-write on a live
 * torrent, and two calls is two chances for a status update to land in between showing a state
 * neither call intended.
 *
 * 32 bits, not 64. `torrent_flags_t` is a uint64 bitfield and every flag libtorrent defines lives
 * at bit 24 or below (torrent_flags.hpp:66-306), so a u32 carries all of them and avoids splitting
 * the value into i32 pairs for a WASM_BIGINT=0 build. If libtorrent ever defines bit 32 this has to
 * become a pair; the static_assert below is what will say so at compile time rather than in the
 * field.
 */
static_assert(static_cast<std::uint64_t>(lt::torrent_flags::i2p_torrent) < (std::uint64_t{1} << 32),
    "a torrent flag now lives above bit 31; lt_torrent_set_flags must carry 64 bits");

LT_API int lt_torrent_set_flags(std::uint32_t id, std::uint32_t flags, std::uint32_t mask) {
  return on_torrent(id, [flags, mask](lt::torrent_handle const& h) {
    h.set_flags(lt::torrent_flags_t(static_cast<std::uint64_t>(flags)),
                lt::torrent_flags_t(static_cast<std::uint64_t>(mask)));
  });
}

// Names a peer that Session.addPeerStream stands behind a made-up address (IPv4, host byte order),
// so libtorrent dials it and the shim answers the dial with the stream. Not connect_peer: a new
// torrent_peer assumes uTP (torrent_peer.cpp) and no flag clears that, so the TCP dial would
// wait behind one uTP attempt. Measured from the call to the dial: 4.1 to 5.4 s through
// connect_peer, 0.19 to 1.24 s with supports_utp cleared.
LT_API int lt_torrent_add_channel_peer(std::uint32_t id, std::uint32_t ipv4, int port) {
  if (!g_session) return -1;
  auto* h = lookup_handle(id);
  if (!h || !h->is_valid()) return -1;
  auto t = h->native_handle();
  if (!t) return -1;
  lt::tcp::endpoint const ep(lt::address_v4(ipv4), static_cast<std::uint16_t>(port));
  if (is_stream_address(ep.address())) g_session->stream_peers.insert(ipv4);
  boost::asio::post(*g_session->ioc, [t, ep] {
    lt::torrent_peer* p = t->add_peer(ep, lt::peer_info::tracker, lt::pex_flags_t{});
    if (p) p->supports_utp = false;
  });
  return 0;
}

/**
 * Announce again now rather than at the next interval.
 *
 * `seconds = 0` means immediately. libtorrent rate limits this internally, so a user leaning on the
 * menu item cannot turn it into a flood aimed at a tracker.
 */
LT_API int lt_torrent_force_reannounce(std::uint32_t id) {
  return on_torrent(id, [](lt::torrent_handle const& h) { h.force_reannounce(); });
}

// 0 top, 1 up, 2 down, 3 bottom. Position is only meaningful for an auto-managed torrent, which is
// why the caller is expected to hide this when the queue is not what is holding the torrent back.
LT_API int lt_torrent_queue_position(std::uint32_t id, int where) {
  if (where < 0 || where > 3) return -1;
  return on_torrent(id, [where](lt::torrent_handle const& h) {
    switch (where) {
      case 0: h.queue_position_top(); break;
      case 1: h.queue_position_up(); break;
      case 2: h.queue_position_down(); break;
      default: h.queue_position_bottom(); break;
    }
  });
}

// bytes per second, 0 for unlimited. Per torrent, and independent of the relay's own metering.
LT_API int lt_torrent_set_upload_limit(std::uint32_t id, std::int32_t bytes_per_second) {
  return on_torrent(id, [bytes_per_second](lt::torrent_handle const& h) { h.set_upload_limit(bytes_per_second); });
}

LT_API int lt_torrent_set_download_limit(std::uint32_t id, std::int32_t bytes_per_second) {
  return on_torrent(id, [bytes_per_second](lt::torrent_handle const& h) { h.set_download_limit(bytes_per_second); });
}

// `keep` leaves the requests that are out alone. Without it, the first deadline of a torrent that has none makes
// libtorrent cancel every request for a piece without one, at every peer. With `not_later`, a piece that is due
// earlier stays so.
LT_API int lt_torrent_set_piece_deadline(std::uint32_t id, std::int32_t piece, std::int32_t deadline_ms, int keep, int not_later) {
  if (!g_session) return -1;
  auto* h = lookup_handle(id);
  if (!h || !h->is_valid()) return -1;
  h->set_piece_deadline(lt::piece_index_t{piece}, deadline_ms,
                        (keep ? lt::torrent_handle::keep_requests : lt::deadline_flags_t{})
                        | (not_later ? lt::torrent_handle::not_later : lt::deadline_flags_t{}));
  return 0;
}

// Drops EVERY deadline on the torrent and demotes each cleared piece to priority 1, not back to the
// default 4. So a caller that clears and then re-prioritizes must do it in that order; the reverse
// silently undoes the priorities it just wrote.
LT_API int lt_torrent_clear_piece_deadlines(std::uint32_t id) {
  if (!g_session) return -1;
  auto* h = lookup_handle(id);
  if (!h || !h->is_valid()) return -1;
  h->clear_piece_deadlines();
  return 0;
}

// Retires one piece from the time-critical set, leaving the others alone. Without this the only
// way to drop an abandoned deadline is clear_piece_deadlines(), which takes the whole set with it.
// Like that call it also drops the piece to priority 1, so the caller has to put back whatever
// priority it wanted the piece to keep.
LT_API int lt_torrent_reset_piece_deadline(std::uint32_t id, std::int32_t piece) {
  if (!g_session) return -1;
  auto* h = lookup_handle(id);
  if (!h || !h->is_valid()) return -1;
  auto const* geo = geometry_for(id);
  if (!geo || piece < 0 || piece >= geo->num_pieces) return -1;
  h->reset_piece_deadline(lt::piece_index_t{piece});
  return 0;
}

static inline lt::download_priority_t clamp_prio(std::uint8_t v) {
  // the field is 3 bits wide, so 8 would store as 0 and silently mark the piece as never-download
  return lt::download_priority_t{static_cast<std::uint8_t>(v > 7 ? 7 : v)};
}

// prios encoding: 0=skip, 1=low, 4=default, 7=top. Positional from piece 0; pieces beyond `count`
// keep their priority. `count` is clamped to the torrent's piece count because libtorrent applies
// this vector with no bound of its own and its asserts are compiled out here, so an over-long array
// would write past piece_picker::m_piece_map. Returns -1 before the torrent-ready record lands,
// since the piece count needed for that clamp is not known yet.
LT_API int lt_torrent_prioritize_pieces(std::uint32_t id,
                                        std::uint8_t const* prios, std::uint32_t count) {
  if (!g_session || !prios) return -1;
  auto* h = lookup_handle(id);
  if (!h || !h->is_valid()) return -1;
  auto const* geo = geometry_for(id);
  if (!geo) return -1;
  if (count > static_cast<std::uint32_t>(geo->num_pieces))
    count = static_cast<std::uint32_t>(geo->num_pieces);
  std::vector<lt::download_priority_t> v(count);
  for (std::uint32_t i = 0; i < count; ++i) v[i] = clamp_prio(prios[i]);
  h->prioritize_pieces(v);
  return 0;
}

// Sparse form: only the listed pieces change, every other piece keeps its priority. It avoids
// rewriting the whole map, so this is the call for a window that moves with the playhead.
// Requires metadata, and filters the indices itself: unlike the positional overload this path has
// no metadata guard inside libtorrent, and it reaches need_picker(), which builds a picker out of a
// zero piece length and then divides by it. Returns -1 before the torrent-ready record lands.
LT_API int lt_torrent_prioritize_piece_list(std::uint32_t id, std::int32_t const* pieces,
                                            std::uint8_t const* prios, std::uint32_t count) {
  if (!g_session || !pieces || !prios) return -1;
  auto* h = lookup_handle(id);
  if (!h || !h->is_valid()) return -1;
  auto const* geo = geometry_for(id);
  if (!geo) return -1;
  std::vector<std::pair<lt::piece_index_t, lt::download_priority_t>> v;
  v.reserve(count);
  for (std::uint32_t i = 0; i < count; ++i) {
    if (pieces[i] < 0 || pieces[i] >= geo->num_pieces) continue;
    v.emplace_back(lt::piece_index_t{pieces[i]}, clamp_prio(prios[i]));
  }
  if (v.empty()) return 0;
  h->prioritize_pieces(v);
  return 0;
}

// Same encoding as the piece priorities, one byte per file. libtorrent resizes this vector to the
// file count itself, padding with the default 4, so a short array silently resets the files it
// omits: always send one byte per file. Setting any file priority also rewrites every piece
// priority to match, so piece-level priorities have to be re-applied after this.
LT_API int lt_torrent_prioritize_files(std::uint32_t id,
                                       std::uint8_t const* prios, std::uint32_t count) {
  if (!prios) return -1;
  std::vector<lt::download_priority_t> v(count);
  for (std::uint32_t i = 0; i < count; ++i) v[i] = clamp_prio(prios[i]);
  return on_torrent(id, [v = std::move(v)](lt::torrent_handle const& h) { h.prioritize_files(v); });
}

// Take a piece back from whatever peers are sitting on it, by cancelling every outstanding request
// for its blocks so any peer may pick them again.
//
// Nothing else does that. cancel_non_critical() skips the pieces that have a deadline, which are the
// ones a player waits for, and patch 0028 asks a second peer for a late block only where one would send
// it sooner. Callers should reach for this only for a read that has already waited.
//
// Deferred onto the io_context rather than run inline: every other entry point here goes through
// torrent_handle's async_call, and native_handle() would bypass that. This keeps the same
// discipline, and mirrors how libtorrent defers its own cancel_non_critical.
LT_API int lt_torrent_cancel_piece_requests(std::uint32_t id, std::int32_t piece) {
  if (!g_session) return -1;
  auto* h = lookup_handle(id);
  if (!h || !h->is_valid()) return -1;
  auto const* geo = geometry_for(id);
  if (!geo || piece < 0 || piece >= geo->num_pieces) return -1;
  auto t = h->native_handle();
  if (!t) return -1;
  boost::asio::post(*g_session->ioc, [t, piece] {
    // a torrent that finished has no picker, and cancel_request would dereference it
    if (!t->has_picker()) return;
    lt::piece_index_t const idx{piece};
    // NOT torrent::cancel_block(): it calls cancel_request(block) with force defaulted to false,
    // and for a block already ON THE WIRE that only sets not_wanted and writes a wire CANCEL, with
    // picker().abort_download() sitting behind `if (force)`. The picker therefore still counts every
    // block as requested, the piece stays piece_full, and piece_full reports priority -1, which
    // removes it from m_pieces entirely and makes add_blocks refuse it. So the piece stays invisible
    // to every picking path and the cancel achieves nothing at all. Measured 2026-08-11: 28 rounds
    // of it over 168 s never freed the piece a read was parked on.
    //
    // Reaching the peers directly and forcing the release is what cancel_non_critical() does, and
    // once the blocks are genuinely released abort_download re-adds the piece to m_pieces at top
    // priority, where the next request_a_block hands it out.
    for (auto* p : *t) {
      // copied, because cancel_request erases from the queue we would be iterating
      auto const dq = p->download_queue();
      for (auto const& k : dq) {
        if (k.block.piece_index != idx) continue;
        // Same filter cancel_non_critical uses, and it is not optional here: a caller retries this
        // every few seconds, and aborting an already-released block a second time decrements
        // num_peers for a peer the picker no longer associates with it, freeing the block out from
        // under whoever holds it now.
        if (k.not_wanted || k.timed_out) continue;
        p->cancel_request(k.block, true);
      }
      auto const rq = p->request_queue();
      for (auto const& k : rq) {
        if (k.block.piece_index != idx) continue;
        p->cancel_request(k.block, true);
      }
    }
  });
  return 0;
}

// Inline rather than posted, so on return the engine no longer claims these pieces and starts no new
// upload read for them. A read already started or a late block from a peer can still reach their
// bytes (Session.forgetPieces says what a deleting storage must do). Call it between ticks, never
// from inside a disk callback.
LT_API int lt_torrent_forget_pieces(std::uint32_t id, std::int32_t const* pieces, std::uint32_t count,
                                    std::int32_t* busy_out) {
  if (!g_session || !pieces) return -1;
  auto* h = lookup_handle(id);
  if (!h || !h->is_valid()) return -1;
  auto t = h->native_handle();
  if (!t) return -1;
  std::vector<lt::piece_index_t> list(pieces, pieces + count);
  int busy = 0;
  int const n = t->forget_pieces(list, busy);
  if (busy_out) *busy_out = busy;
  return n;
}

// Reset and disconnect every uTP peer we can dial back, kept for lt_session_redial_cut_peers. The
// shim calls this when it has replaced the udp socket those peers rode on (library_fkn.js, attachUdp).
//
// Nothing tells libtorrent the old socket is gone. Measured against transmission seeders through a
// relay away for 20 s: each connection sat until uTP gave up on its resends (utp_num_resends 8, 196
// to 200 s after the drop) or until peer_timeout (240 s), and min_reconnect_time then held the
// redial back 60 s.
//
// The reset is what lets a new connection in: a remote keeps its side of the old one until its own
// resends give up and turns a second connection from us away meanwhile. Against 4 transmission
// seeders, alternated: bytes again 4.0 to 4.5 s after the relay with the reset, 4.5 to 12.0 s
// without it (4 runs each). A libtorrent remote also takes the FIN the disconnect sends, but only
// after every packet of ours it never got, and those are resent on a timer the outage has backed
// off. With such packets (tests/rig/rel-outage.mjs --queued, a relay away 20 s, alternated): no
// uTP byte within 40 s in 4 of 12 runs while the reset carried upstream's random sequence number,
// which a libtorrent remote drops when it lies past its reorder window, and in 0 of 12 since
// patch 0015 numbers it.
//
// A peer that dialled in over uTP is left alone: its source port is its listen port, so libtorrent
// never marks it connectable (peer_list.cpp update_peer_port) and nothing would dial it back, while
// its remote is still resending and the connection carries on by itself. Measured with our seed
// behind the relay and a libtorrent leech that had dialled in: bytes again 2.3 to 4.3 s after the
// relay left alone (5 runs), 62 to 63 s when it was cut and the leech waited out its own
// min_reconnect_time.
LT_API int lt_session_cut_utp_peers() {
  if (!g_session) return -1;
  boost::asio::post(*g_session->ioc, [] {
    if (!g_session) return;
    for (auto& [id, h] : g_session->handles) {
      auto t = h.native_handle();
      if (!t) continue;
      // copied, because a disconnect leaves the torrent's connection list
      std::vector<std::shared_ptr<lt::peer_connection>> cut;
      for (auto* p : *t) {
        auto* peer = p->peer_info_struct();
        if (lt::aux::is_utp(p->get_socket()) && peer && peer->connectable) cut.push_back(p->self());
      }
      for (auto const& p : cut) {
        if (auto* s = boost::get<lt::aux::utp_stream>(&p->get_socket()); s && s->get_impl())
          s->get_impl()->send_reset(s->get_impl()->ack_nr());
        g_session->cut.push_back({t, p->remote().address(), p->peer_info_struct()});
        p->disconnect(boost::asio::error::network_reset, lt::operation_t::sock_read);
      }
    }
  });
  return 0;
}

// Make every peer lt_session_cut_utp_peers cut since the last call, and not connected again, a
// connect candidate now.
// Clearing last_connected is what lifts min_reconnect_time; fast_reconnect() would too, but only
// twice in a peer's life.
//
// The shim calls this once the socket has stayed up 2 s, never while it is down, where a dial would
// fail and raise the peer's failcount. The 2 s are for a remote that dials us back on the reset, as a
// transmission seed does: a redial in the same second crossed it in 1 of 5 runs, each side kept a
// different one of the two connections, both were closed, and the bytes came back 44.0 s after the
// relay.
LT_API int lt_session_redial_cut_peers() {
  if (!g_session) return -1;
  boost::asio::post(*g_session->ioc, [] {
    if (!g_session) return;
    for (auto const& c : g_session->cut) {
      auto t = c.t.lock();
      if (!t) continue;
      // the pointer is only followed once the peer list still holds it
      auto const [first, last] = t->find_peers(c.a);
      if (std::find(first, last, c.peer) != last && !c.peer->connection) c.peer->last_connected = 0;
    }
    g_session->cut.clear();
  });
  return 0;
}

// Every torrent asks its trackers and the DHT for people now, or only those that know nobody.
static void ask_for_peers(bool all) {
  // libtorrent's own list rather than `handles`, which a torrent joins only at its alert pass
  for (auto const& h : g_session->ses->native_handle()->get_torrents()) {
    if (!all && h.native_handle()->num_known_peers() > 0) continue;
    h.force_reannounce(0, -1, lt::torrent_handle::ignore_min_interval);
    h.force_dht_announce();
  }
}

// Announce `port` to trackers and the DHT from now on, at once: the shim calls it when the udp socket
// comes up on a port they were not told, or have forgotten (library_fkn.js, announce). libtorrent
// caches its listen ports at setup and every announce path reads tcp/udp_external_port(), which return
// the first non-zero mapping port; NAT-PMP is off in this build, so nothing else writes its slot. 0
// clears it.
LT_API int lt_session_set_external_port(int port) {
  if (!g_session || port < 0 || port > 65535) return -1;
  boost::asio::post(*g_session->ioc, [port] {
    if (!g_session || !g_session->ses) return;
    g_session->ses->native_handle()->for_each_listen_socket([port](lt::aux::listen_socket_handle const& s) {
      if (auto* ls = s.get()) {
        ls->tcp_port_mapping[lt::portmap_transport::natpmp].port = port;
        ls->udp_port_mapping[lt::portmap_transport::natpmp].port = port;
      }
    });
    ask_for_peers(true);
  });
  return 0;
}

// The network is back, or there for the first time on a page that opened without one: the shim calls it when the udp socket
// comes up after an outage, ahead of an lt_session_set_external_port. What failed meanwhile says nothing, so names are looked
// up again (patch 0031), and a torrent that knows nobody asks again: its trackers had put their next try off by minutes and the
// DHT by up to fifteen. The others dial the people they know.
LT_API int lt_session_network_back() {
  if (!g_session) return -1;
  boost::asio::post(*g_session->ioc, [] {
    if (!g_session || !g_session->ses) return;
    g_session->ses->native_handle()->network_back();
    ask_for_peers(false);
  });
  return 0;
}

LT_API int lt_torrent_set_file_priority(std::uint32_t id, std::int32_t file, std::uint8_t prio) {
  if (!g_session) return -1;
  // libtorrent deliberately supports selecting a file before metadata arrives, so only bound the
  // index once the file count is actually known
  auto const* geo = geometry_for(id);
  if (file < 0 || (geo && file >= geo->num_files)) return -1;
  return on_torrent(id, [file, p = clamp_prio(prio)](lt::torrent_handle const& h) { h.file_priority(lt::file_index_t{file}, p); });
}
