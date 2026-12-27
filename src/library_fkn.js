addToLibrary({
  $FKN__deps: ['$ERRNO_CODES'],
  // emscripten's jsifier JSON-serializes this object's data members, so a live `new Map()` in the literal below becomes `{}`
  $FKN__postset: 'FKN.fds = new Map(); FKN.freeFds = [];',
  $FKN: {
    initialized: false,
    debug: false,

    // Emscripten uses WASI errno values, NOT Linux's; anything we set/return as an errno from this file MUST use these
    err: {
      AGAIN: 6,
      BADF: 8,
      CONNREFUSED: 14,
      CONNRESET: 15,
      FAULT: 21,
      INPROGRESS: 26,
      INVAL: 28,
      IO: 29,
      MFILE: 33,
      NOSYS: 52,
      NOTCONN: 53,
      NOTSOCK: 57,
      TIMEDOUT: 73,
    },
    // A host socket's error by its code, as its errno is Node's (negative, Linux numbering) rather than one of these
    nodeErr: { ECONNREFUSED: 14, EHOSTUNREACH: 23, ENETUNREACH: 40, ETIMEDOUT: 73 },

    // Asio's select_reactor on Emscripten uses select() with FD_SETSIZE=1024, so fds must stay strictly below that
    // start at 16 to leave libc room for stdio (0-2) and any sockfs entries Emscripten allocates before the shim takes over; closeFd's `fd >= 16 && fd < 1024` reuse guard is coupled to this value and to FD_SETSIZE
    nextFd: 16,
    fds: null,
    freeFds: null,

    pendingTick: false,
    // A MessageChannel post has no 4ms setTimeout-min-delay floor and doesn't starve macrotasks the way
    // self-rearming queueMicrotask does. Not a timer each time: a 16 ms wait after a tick that found nothing to do
    // held every receive burst back, and capped a download from 4 local seeders at about 10 MB/s.
    scheduleTick() {
      FKN.stats.schedule++
      // a socket event can land after teardown, with no session left to tick
      if (FKN.pendingTick || !FKN._mc) return
      FKN.pendingTick = true
      if (performance.now() < FKN.timersAt) FKN._mc.port2.postMessage(null)
      else setTimeout(FKN._timerTick)
    },
    // Safari runs no timer in a worker that always has a message waiting, so a loop of posts alone stops the host's
    // timers for as long as the engine is busy (2 s of 2 s, WebKit 27.2, 2026-12-25). Ten turns a second are enough:
    // each costs the engine about 1 ms, and up to 80 ms in a hidden Chromium page on macOS.
    TIMERS_EVERY_MS: 100,
    timersAt: 0,
    _timerTick() {
      FKN.timersAt = performance.now() + FKN.TIMERS_EVERY_MS
      if (FKN.pendingTick) FKN._doTick()
    },
    _doTick() {
      FKN.pendingTick = false
      if (!Module._lt_session_tick) return
      FKN.stats.tick++
      if (Module._lt_session_tick() > 0) FKN.scheduleTick()
    },
    _mcInit() {
      if (FKN._mc) return
      FKN._mc = new MessageChannel()
      FKN._mc.port1.onmessage = FKN._doTick
    },

    /**
     * Release everything that outlives the session, called from Session.destroy().
     *
     * The tick pump's MessageChannel is the one that matters: port1 carries a live onmessage
     * handler and nothing ever closed it, so it survived _lt_session_destroy() along with any fd
     * the session did not close on its way out. In a browser that is a slow leak per engine
     * handover; under node it holds the event loop open for good, which is how it was found (a
     * passing test left `node --test` unable to finish and every other file reported interrupted).
     *
     * Safe to call twice, and safe to call before init: every branch is guarded.
     */
    teardown() {
      if (FKN._mc) {
        try { FKN._mc.port1.onmessage = null } catch (e) {}
        try { FKN._mc.port1.close() } catch (e) {}
        try { FKN._mc.port2.close() } catch (e) {}
        FKN._mc = null
      }
      FKN.pendingTick = false
      clearTimeout(FKN.announceTimer)
      FKN.announced = 0
      // closeFd deletes as it goes, so iterate a copy
      for (const fd of [...FKN.fds.keys()]) FKN.closeFd(fd)
      FKN.initialized = false
    },

    stats: {
      socket: 0, bind: 0, listen: 0, accept: 0, acceptEmpty: 0, acceptQueued: 0, connect: 0, close: 0,
      recv: 0, recvfrom: 0, send: 0, sendto: 0,
      poll: 0, pollReady: 0, pollCalls: 0,
      setsockopt: 0, getsockopt: 0, getsockname: 0, getpeername: 0, fcntl: 0, ioctl: 0,
      schedule: 0, tick: 0,
      udpRx: 0, udpTx: 0, tcpRx: 0, tcpTx: 0,
      dnsReq: 0, dnsDone: 0,
      diskRead: 0, diskWrite: 0,
    },

    storage: null,

    /**
     * What the engine is holding open RIGHT NOW, one entry per receiving socket.
     *
     * The number every tracker, PEX peer and DHT node has been given is `announced`, and it stays
     * true only for as long as these sockets keep holding it: after a dropped tunnel it can be a port
     * nobody is bound to. Both reopens ask for it again, and take whatever is free only once the
     * relay says it can never be had on this session (portGone) or somebody else holds it past
     * KEEP_PORT_MS. A udp socket that heals on another number moves the announce with it (announce).
     * A listener that does is left there, on a number nobody dials, and so is one that heals before
     * the udp socket after a switch: it is refused the old number and takes what is free before the
     * announce moves. A tunnel gives each transport its lowest free public port, so the two likely
     * land on one number; not measured.
     *
     * Reading this is what lets a caller tell those apart instead of showing a dead port with
     * confidence. It is a snapshot: nothing here is retained, and the fd table is the only source.
     */
    listeners() {
      const out = []
      for (const st of FKN.fds.values()) {
        if (st.closed) continue
        if (st.kind === 'tcp-listen') {
          out.push({
            transport: 'tcp',
            port: st.localPort ?? null,
            up: !!st.listening,
            healing: !!st.listenReopening,
            authRequired: !!st.authRequired,
            attempts: st.listenReopenAttempts || 0,
          })
        } else if (st.kind === 'udp' && st.bound) {
          out.push({
            transport: 'udp',
            port: st.localPort ?? null,
            // a udp socket has no accept step, so `dead` (set by reopenUdp, cleared when a replacement
            // is listening) is the whole of its liveness
            up: !st.dead,
            healing: !!st.dead,
            attempts: st.reopenAttempts || 0,
          })
        }
      }
      return out
    },

    newFd(state) {
      const fd = FKN.freeFds.length
        ? FKN.freeFds.pop()
        : FKN.nextFd < 1024 ? FKN.nextFd++ : -1
      if (fd < 0) {
        FKN.closeState(state)
        return -FKN.err.MFILE
      }
      state.error = 0
      state.recv = state.recv || { chunks: [], total: 0, fin: false, error: 0 }
      state.writable = true
      FKN.fds.set(fd, state)
      return fd
    },

    closeState(state) {
      try {
        if (state.socket?.destroy) state.socket.destroy()
        else if (state.socket?.close) state.socket.close()
        if (state.server) state.server.close()
      } catch (e) {}
    },

    closeFd(fd) {
      const s = FKN.fds.get(fd)
      if (!s) return
      FKN.fds.delete(fd)
      if (fd >= 16 && fd < 1024) FKN.freeFds.push(fd)
      // marked before tearing it down, so the close handler reads this as the fd going away rather than an outage worth reopening for
      s.closed = true
      clearTimeout(s.authTimer)
      clearTimeout(s.listenRetryTimer)
      FKN.closeState(s)
    },

    /**
     * The four endpoints of an accepted socket, or null while it cannot yet name its peer.
     *
     * Read ONE PROPERTY AT A TIME. node answers `undefined` for an endpoint it does not have, but
     * @fkn/lib's Socket THROWS `Socket is not connected` from every address getter until the
     * promise behind it resolves, so a single try block around all six abandons the other five on
     * the first throw and the fd ends up with no remote address at all.
     */
    endpointsOf(sock) {
      const read = (name) => { try { return sock[name] } catch (e) { return undefined } }
      const remoteAddr = read('remoteAddress')
      if (!remoteAddr) return null
      return {
        localAddr: read('localAddress'),
        localPort: read('localPort'),
        localFamily: read('localFamily'),
        remoteAddr,
        remotePort: read('remotePort'),
        remoteFamily: read('remoteFamily'),
      }
    },

    // ~1 second. The endpoints land on the next microtask in practice, so this is a bound on a
    // socket that will never name its peer rather than a schedule anything waits out.
    ACCEPT_ENDPOINT_ATTEMPTS: 64,

    /**
     * Hand an accepted socket to libtorrent, but never before it can name its peer.
     *
     * node fills an accepted socket's endpoints in BEFORE it emits 'connection'. @fkn/lib does not:
     * its Server builds the Socket from a promise and publishes the endpoints in a `.then()` while
     * the emit is synchronous, so for at least one microtask every address getter throws. Measured
     * in a browser against the live relay on 2026-08-15, on every accepted socket, in every realm.
     *
     * That matters because libtorrent calls remote_endpoint() the instant it accepts and, when the
     * call fails, returns with NO alert and NO reply (session_impl::incoming_connection). A peer
     * would see its connection accepted and then silence, which is indistinguishable from the relay
     * never delivering it. Snapshot the endpoints once they read, and let accept() serve them from
     * the snapshot rather than from a getter whose timing it does not control.
     */
    queueAccepted(st, sock) {
      const ready = FKN.endpointsOf(sock)
      if (ready) { FKN.pushAccepted(st, sock, ready); return }
      let attempts = 0
      const retry = () => {
        const endpoints = FKN.endpointsOf(sock)
        if (endpoints) { FKN.pushAccepted(st, sock, endpoints); return }
        if (++attempts > FKN.ACCEPT_ENDPOINT_ATTEMPTS) { try { sock.destroy() } catch (e) {} ; return }
        setTimeout(retry, 16)
      }
      queueMicrotask(retry)
    },

    pushAccepted(st, sock, endpoints) {
      // the listen fd can be closed while a socket waits for its endpoints, and nothing would ever
      // drain a queue whose owner is gone
      if (st.kind !== 'tcp-listen' || st.closed) { try { sock.destroy() } catch (e) {} ; return }
      st.acceptQueue.push({ sock, endpoints })
      FKN.stats.acceptQueued++
      FKN.scheduleTick()
    },

    /**
     * Handlers for a listening server, guarded on identity so a replaced server's late events
     * cannot reach the state that now owns its successor. Shared by listen() and the reopen.
     */
    wireListener(st, server, reservedPort) {
      const mine = () => !st.closed && st.server === server
      server.on('connection', (sock) => {
        if (!mine()) { try { sock.destroy() } catch (e) {} ; return }
        FKN.queueAccepted(st, sock)
      })
      // not kept as st.error: nothing on a listener clears it, so select would hand the fd to
      // accept() on every pass, and an accept() failing with it would end libtorrent's accepting
      // here (session_impl.cpp on_accept_connection)
      server.on('error', (err) => { if (mine()) FKN.listenFailed(st, 'error', err) })
      // a dropped tunnel usually looks like a clean close rather than an error, exactly as for udp
      server.on('close', () => { if (mine()) FKN.listenFailed(st, 'close') })
      server.on('listening', () => {
        if (!mine()) return
        let a
        try { a = server.address() } catch {}
        // A late answer must name the same port, just as during the reservation.
        if (reservedPort && a?.port !== reservedPort) { FKN.stopListener(st); return }
        st.listening = true
        st.authRequired = false
        st.authPort = 0
        // a healed acceptor starts its backoff over, so a later drop is not punished for this one
        st.listenReopenAttempts = 0
        st.outageAt = null
        if (a) { st.localAddr = a.address; st.localPort = a.port; st.localFamily = a.family }
        if (st.homePort == null) st.homePort = st.localPort
      })
    },

    // Short at the top, so a relay that is back is found within 2 s of answering again: measured with
    // the old 10 s and 30 s rungs, a relay away for 20 s was found 24.5 s after it came back.
    LISTEN_REOPEN_DELAYS: [250, 1000, 2000],

    /**
     * How long an outage may last while a reopen asks for nothing but the announced port, the one
     * trackers, PEX, the DHT and the readout know. A relay that restarted frees it at once; one that
     * lost our connection holds it for the old session until that session times out. Past this a
     * refused bind to it is followed at once by one to any free port, since the number may be
     * somebody else's by then and a socket on the wrong port still beats none, while a relay that
     * comes back with it free still hands it back.
     */
    KEEP_PORT_MS: 60000,

    // The port trackers and the DHT are given: the reservation's, or the udp fd's first, and from then
    // the one it heals on (announce). The udp fd drives it, as reserve() anchors the announce on UDP.
    announced: 0,

    // The port a reopen asks for: the announced one, or a listener's own first before there is one.
    // `anyPortNext` marks an ask whose refusal is followed at once by one for any port: past
    // KEEP_PORT_MS, and from the start for a listener that held another number.
    keepPort(st) {
      const home = FKN.announced || st.homePort
      if (st.anyPortNext || !home) { st.anyPortNext = false; return 0 }
      if (st.localPort === home && Date.now() - st.outageAt < FKN.KEEP_PORT_MS) return home
      st.anyPortNext = true
      return home
    },

    // UDP and older brokers give the original text. Only a permanent refusal should skip
    // the time allowed for the previous session to release the advertised port.
    portGone(err) {
      const m = String(err?.message)
      return FKN.PORT_GONE.includes(m) || m.startsWith('Cannot assign requested address')
        || err?.code === 'EADDRNOTAVAIL' || err?.code === 'EACCES'
    },
    PORT_GONE: [
      'the port is not a public port of the tunnel',
      "the port is one of the relay's IP tunnels'",
      'requested port is reserved for node services',
      'requested port is below the minimum bindable port',
      'the tunnel has no such local address',
    ],

    // A failure that starts an outage, or one inside it. A refused any-port ask stays on the ladder:
    // some portGone texts are about the address, and would otherwise ask again at once for good.
    outage(st, err) {
      if (st.outageAt == null) { st.outageAt = Date.now(); st.anyPortNext = false }
      if (st.asked && FKN.portGone(err)) st.anyPortNext = true
    },

    // A reopen never names st.localAddr: on a tunnel that is the relay's public address, or the
    // tunnel's own for a private udp port, and either is refused for good once the tunnel is replaced.
    wildcard(st) { return st.family === 'IPv6' ? '::' : '0.0.0.0' },

    /**
     * When a move is announced again. A forced announce is lost on a tracker with one in flight,
     * whose reply sets the next announce a whole interval away (torrent::tracker_response), and a
     * tracker has 30 s to answer (tracker_completion_timeout).
     */
    ANNOUNCE_AGAIN_MS: 30000,
    announceTimer: null,

    /**
     * The outage past which the same port is announced again. Each try that failed meanwhile put off a tracker's next
     * one, up to an hour (announce_entry.cpp): with its port given back, a finished torrent was announced 12 minutes
     * after an hour away and 43 after five. After a shorter one a tracker still lists the person.
     */
    ANNOUNCE_AFTER_MS: 600000,

    // the udp fd came up on `port`, which trackers and the DHT were not told or have forgotten: they are told now, and again
    announce(port) {
      FKN.announced = port
      for (const st of FKN.fds.values()) st.retryOnMove?.(port)
      const tell = () => { Module._lt_session_set_external_port?.(port); FKN.scheduleTick() }
      clearTimeout(FKN.announceTimer)
      FKN.announceTimer = setTimeout(tell, FKN.ANNOUNCE_AGAIN_MS)
      tell()
    },

    // the delay before a reopen, logged only while it is still growing: past that the relay is simply
    // away, and a line every 2 s says nothing the first one did not
    reopenDelay(st, delays, attempt, what, why) {
      if (st.anyPortNext) return 0
      const delay = delays[Math.min(attempt - 1, delays.length - 1)]
      if (attempt <= delays.length) console.warn('[FKN] ' + what + ' ' + why + ', reopening in ' + delay + 'ms (attempt ' + attempt + ')')
      return delay
    },

    /**
     * Put the acceptor back after the relay session under it goes away.
     *
     * Without this a dropped tunnel ends inbound TCP for the life of the page: the UDP fd heals
     * itself through reopenUdp, but a listening fd had no equivalent, so libtorrent kept announcing
     * a port nothing was bound to any more and every peer that tried to dial in reached nothing.
     *
     * The announced port is asked for by name on purpose, unlike an ordinary bind: trackers, PEX and
     * the DHT have already published this number, so holding it is the difference between healing
     * and silently moving (KEEP_PORT_MS), and after the udp fd moved it pairs TCP with UDP again.
     */
    reopenListen(st, why, err) {
      if (st.closed || st.listenReopening || st.kind !== 'tcp-listen') return
      st.listening = false
      st.listenReopening = true
      FKN.outage(st, err)
      st.listenReopenAttempts = (st.listenReopenAttempts || 0) + 1
      // TCP reports EADDRINUSE for both a reserved port and a temporary conflict. Peers dial
      // the UDP port, so follow a move immediately, whether UDP answered before or after TCP.
      const busy = err?.code === 'EADDRINUSE' && st.asked
      const moved = busy && st.asked !== FKN.announced
      const delay = moved ? 0 : FKN.reopenDelay(st, FKN.LISTEN_REOPEN_DELAYS, st.listenReopenAttempts, 'tcp listener', why)
      const retry = () => {
        st.retryOnMove = null
        st.listenReopening = false
        if (st.closed || st.kind !== 'tcp-listen') return
        if (busy && st.asked !== FKN.announced) st.anyPortNext = !FKN.announced
        FKN.relisten(st)
      }
      st.listenRetryTimer = setTimeout(retry, delay)
      if (busy && delay) {
        st.retryOnMove = (port) => {
          if (port === st.asked) return
          clearTimeout(st.listenRetryTimer)
          retry()
        }
      }
    },

    // a fresh server under the fd, asking for `port`, or for keepPort's answer when none is given
    relisten(st, port) {
      st.asked = 0
      const stale = st.server
      let server
      try { server = FKN.net.createServer() }
      catch (e) { FKN.listenFailed(st, 'create-failed', e); return }
      st.server = server
      FKN.wireListener(st, server)
      // reassigning st.server first is what disarms the stale server's handlers
      try { stale?.close?.() } catch (e) {}
      st.asked = port ?? FKN.keepPort(st)
      try { server.listen(st.asked, FKN.wildcard(st)) }
      catch (e) { FKN.listenFailed(st, 'listen-threw', e) }
    },

    // Detach first so the close event cannot start the next attempt.
    stopListener(st) {
      const server = st.server
      st.server = null
      st.listening = false
      st.authRequired = false
      st.authPort = 0
      try { server?.close() } catch {}
    },

    // A device refusal ends the request. For a signed-in account, a port that was
    // taken while the listener waited for sign-in can be replaced at once.
    listenFailed(st, why, err) {
      if (st.closed || st.listenReopening) return
      st.listening = false
      if (FKN.host?.deviceListenRefused?.(err)) return FKN.stopListener(st)
      if (FKN.host?.listenNeedsAccount?.(err)) FKN.parkListen(st)
      else if (st.authPort) { st.authPort = 0; FKN.relisten(st, 0) }
      else { st.authRequired = false; FKN.reopenListen(st, why, err) }
    },

    /**
     * How often a listen the relay refused for want of a signed-in account is asked again. The broker
     * presents the account to the relay session when it changes and every 60 s, so a listener comes
     * back within about a minute of signing in, without a reload.
     */
    AUTH_RETRY_MS: 60000,

    // Not healing: the relay refuses every listen of this session until the person signs in, so the
    // fd holds no server and asks once per AUTH_RETRY_MS instead of on the reopen ladder.
    parkListen(st) {
      if (!st.authRequired) console.warn('[FKN] tcp listener needs a signed-in account, asking again every ' + FKN.AUTH_RETRY_MS / 1000 + ' s')
      st.authRequired = true
      st.authPort = 0
      const refused = st.server
      // cleared before close(), so the refused server's own 'close' (@webvpn/net and Node emit one) is not read as an outage
      st.server = null
      try { refused?.close?.() } catch (e) {}
      // closeFd clears it, so it never fires on a closed fd
      st.authTimer = setTimeout(() => {
        // the announced port, the reserved one until the udp fd moved, named as reserve() names it:
        // past THE INVARIANT (FKN_bind), as no TCP socket of ours holds it
        st.authPort = FKN.prebound ? FKN.announced || FKN.prebound.port : 0
        FKN.relisten(st, st.authPort)
      }, FKN.AUTH_RETRY_MS)
    },

    // the datagram socket under a udp fd does not survive losing the connection, so the fd keeps its identity and the socket underneath is replaced, re-bound to the same local port
    UDP_REOPEN_DELAYS: [250, 1000, 2000],

    /**
     * The outage past which a healed udp socket has its uTP peers reset and dialled again. The reopen
     * heals 0.25, 1.25, 3.25 or 5.25 s after the drop, so a relay back within about 3 s leaves the
     * connections alone, and they carry on by themselves, every remote still resending: measured,
     * bytes again 0.95 s after a relay away for 1 s and 2.2 to 3.4 s after one away for 2 s with the
     * connections kept, against 5.4 to 6.5 s and 4.4 to 5.2 s with the redial. Each resend backs off
     * further, so a connection kept through a longer outage waits about as long again for its next one.
     */
    REDIAL_AFTER_MS: 4000,

    // how long a healed udp socket has to stay up before the peers it cut are dialled again
    // (wrapper.cpp, lt_session_redial_cut_peers)
    REDIAL_WAIT_MS: 2000,
    redialTimer: null,

    // `adopt` is a socket the host bound before the session existed, already listening on the port
    // wrapper.cpp was told to announce. Adopting it rather than binding a fresh one is what keeps
    // the announced port true: a socket bound after the fact could not get that number back, since
    // the relay now honours a requested port and would refuse the one we are already holding.
    attachUdp(st, adopt) {
      const sock = adopt || FKN.dgram.createSocket({ type: st.family === 'IPv6' ? 'udp6' : 'udp4' })
      st.socket = sock
      // A replacement is nothing to write to until its bind is granted ('listening'), and while the
      // relay is away every one is refused. Counted as live from here, the fd read writable for that
      // moment, libtorrent wrote the uTP resends that were waiting for it into a socket with no port,
      // and each was lost and told as sent, so the connection resent on its next timeout and not when
      // the socket came back. Measured with a seed behind a relay away 22 s and a peer that had
      // dialled in: no byte within 12 s of the relay's return in the 2 runs of 25 where a datagram
      // went to the last refused replacement, 1.8 to 3.6 s in the other 23.
      st.dead = !!st.bound && !adopt

      // Every handler below is guarded on identity, because they close over the STATE and the state
      // outlives the socket: a reopen or an adoption replaces st.socket while the old socket is
      // still capable of emitting. Without the guard a discarded socket's 'close' tore down the
      // live replacement, costing two rounds per reopen. Guarding rather than removing the
      // listeners is deliberate: an EventEmitter with no 'error' listener THROWS on emit, and
      // @fkn/lib's dgram emits 'error' from a promise catch at arbitrary later times, so stripping
      // them converts a harmless stale event into an uncaught throw in the worker.
      const mine = () => st.socket === sock
      sock.on('message', (data, rinfo) => {
        if (!mine()) return
        const _t0 = performance.now()
        FKN._dbgWorkerUdpPkts++
        FKN._dbgWorkerUdpBytes += data.length || data.byteLength || 0
        // CRITICAL: copy the buffer - @fkn/lib's WebTransport datagram reader re-uses backing buffers across reads
        const src = data instanceof Uint8Array ? data : new Uint8Array(data.buffer || data)
        const copy = new Uint8Array(src.length)
        copy.set(src)
        st.udpRecv.push({
          data: copy,
          address: rinfo.address, port: rinfo.port, family: rinfo.family,
        })
        FKN.scheduleTick()
        FKN._dbgJsBusyUs += (performance.now() - _t0) * 1000
        FKN._dbgJsHandlerCalls++
      })
      // Not kept as st.error. Nothing would clear it on a udp fd, so select would report the fd
      // ready on every pass and one tick would spin for good. Returning it once from recvfrom is no
      // better: on almost any read error libtorrent stops reading the fd for good
      // (session_impl.cpp on_udp_packet), so the replacement socket would never be read. The
      // reopen is the whole answer.
      sock.on('error', (err) => { if (mine()) FKN.reopenUdp(st, 'error', err) })
      // a dropped tunnel usually looks like a clean close rather than an error
      sock.on('close', () => { if (mine()) FKN.reopenUdp(st, 'close') })
      sock.on('listening', () => {
        if (!mine()) return
        const a = sock.address()
        st.localAddr = a.address; st.localPort = a.port; st.localFamily = a.family
        const away = st.outageAt == null ? 0 : Date.now() - st.outageAt
        if (st.outageAt != null) Module._lt_session_network_back?.()
        if (a.port !== FKN.announced || away > FKN.ANNOUNCE_AFTER_MS) FKN.announce(a.port)
        st.dead = false
        // a healed socket starts its backoff over, so a later drop is not punished for this one
        st.reopenAttempts = 0
        if (st.outageAt != null) {
          // healed: the uTP peers rode the socket this one replaces
          if (away > FKN.REDIAL_AFTER_MS) Module._lt_session_cut_utp_peers?.()
          clearTimeout(FKN.redialTimer)
          FKN.redialTimer = setTimeout(() => { Module._lt_session_redial_cut_peers?.(); FKN.scheduleTick() }, FKN.REDIAL_WAIT_MS)
          FKN.scheduleTick()
        }
        st.outageAt = null
      })

      if (adopt) {
        // 'listening' fired before this fd existed, so the handler above will never run for it:
        // read the granted address now or getsockname keeps answering with the requested port.
        try {
          const a = sock.address()
          st.localAddr = a.address; st.localPort = a.port; st.localFamily = a.family
          FKN.announced = a.port
        } catch (e) {}
        st.bound = true
        return sock
      }
      // peers learned the port from the DHT's implied_port and keep dialling it (KEEP_PORT_MS)
      if (st.bound) {
        st.asked = FKN.keepPort(st)
        try { sock.bind(st.asked, FKN.wildcard(st)) }
        catch (e) { FKN.reopenUdp(st, 'bind', e) }
      }
      return sock
    },

    reopenUdp(st, why, err) {
      if (st.closed || st.reopening) return
      st.dead = true
      st.reopening = true
      FKN.outage(st, err)
      // the peers a heal cut wait for the next one that lasts
      clearTimeout(FKN.redialTimer)
      FKN.stats.udpReopen = (FKN.stats.udpReopen || 0) + 1
      st.reopenAttempts = (st.reopenAttempts || 0) + 1
      const delay = FKN.reopenDelay(st, FKN.UDP_REOPEN_DELAYS, st.reopenAttempts, 'udp socket', why)
      setTimeout(() => {
        st.reopening = false
        if (st.closed) return
        // Close it, but leave its handlers attached: attachUdp's are identity-guarded, so the stale
        // socket's own events land on a no-op, and removing them would make a later 'error' throw.
        try { st.socket?.close?.() } catch (e) {}
        try {
          FKN.attachUdp(st)
          FKN.scheduleTick()
        } catch (e) {
          FKN.reopenUdp(st, 'reopen-failed')
        }
      }, delay)
    },

    // 100.64.0.0/10, where Session.addPeerStream (src/index.ts) takes its made-up addresses from.
    // Nothing on any network stands behind one, so the host's net and dgram are never given one.
    isStreamAddress(ep) {
      if (ep.family !== 'IPv4') return false
      const parts = ep.address.split('.')
      return parts[0] === '100' && (parts[1] & 0xc0) === 0x40
    },

    /**
     * Queue what a connected socket delivers, for a dialled socket and an accepted one alike.
     *
     * A socket may set `maxRecvQueue`: once its unread bytes pass it the socket is destroyed, and
     * libtorrent reads a reset and asks other peers for what this one owed. It is the only bound
     * there is for a stream that cannot pause its sender. No relay socket sets it.
     */
    wireTcp(st, sock) {
      sock.on('data', (chunk) => {
        if (st.diag) st.diag.dataChunks++
        // CRITICAL: copy the chunk - @fkn/lib's TCP stream re-uses backing buffers across reads, and stashing the original surfaces as hash-piece-failed alerts and instant peer bans
        const src = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
        const copy = new Uint8Array(src.length)
        copy.set(src)
        st.recv.chunks.push(copy)
        st.recv.total += copy.length
        if (st.recv.total > sock.maxRecvQueue) {
          st.recv.chunks = []
          st.recv.total = 0
          st.error = st.recv.error = FKN.err.CONNRESET
          try { sock.destroy(new Error('unread bytes passed maxRecvQueue')) } catch (e) {}
        }
        FKN.scheduleTick()
      })
      sock.on('end', () => { st.recv.fin = true; FKN.scheduleTick() })
      sock.on('close', () => { st.recv.fin = true; FKN.scheduleTick() })
      sock.on('error', (err) => {
        st.error = FKN.nodeErr[err?.code] || FKN.err.CONNRESET
        st.recv.error = st.error
        FKN.scheduleTick()
      })
      if (sock.backpressure === true) sock.on('drain', () => { st.sendBlocked = false; FKN.scheduleTick() })
    },

    /**
     * The one place a tcp socket is written: send, and sendmsg with several buffers. `read` copies
     * the bytes out of the heap, and is not called while the socket is held back.
     *
     * A socket with `backpressure === true` is held back after a write() that answered false, until
     * its 'drain': send answers EAGAIN and the fd is not reported writable meanwhile (reported
     * writable, a tick would retry the send without end). Every other socket is written to
     * whatever write() answers.
     */
    writeTcp(st, len, read) {
      if (st.sendBlocked) return -FKN.err.AGAIN
      if (!st.socket.write(read())) {
        FKN.stats._writeBackpressure = (FKN.stats._writeBackpressure || 0) + 1
        if (st.socket.backpressure === true) st.sendBlocked = true
      }
      FKN.stats.tcpTx += len
      if (st.diag) {
        st.diag.tcpTxBytes = (st.diag.tcpTxBytes || 0) + len
        st.diag.firstSendLen = st.diag.firstSendLen ?? len
      }
      return len
    },

    // the one place a datagram leaves: sendto, and sendmsg with several buffers
    sendUdp(st, addrPtr, addrLen, len, read) {
      const ep = addrPtr
        ? FKN.readSockaddr(addrPtr, addrLen)
        : (st.remoteAddr
            ? { address: st.remoteAddr, port: st.remotePort, family: st.remoteFamily }
            : null)
      if (!ep) return -FKN.err.INVAL
      // dropped, and reported as sent
      if (FKN.isStreamAddress(ep)) return len
      // EAGAIN is the honest answer while the socket is being replaced, a replacement that waits for
      // its bind included: reporting a send as delivered over a socket that is gone makes the loss
      // invisible. A reopen is under way whenever `dead` is set, so none is asked for here.
      if (st.dead) return -FKN.err.AGAIN
      try {
        st.socket.send(read(), 0, len, ep.port, ep.address)
      } catch (e) {
        FKN.reopenUdp(st, 'send-threw')
        return -FKN.err.AGAIN
      }
      FKN.stats.udpTx += len
      return len
    },

    init() {
      if (FKN.initialized) return
      const host = Module.fkn
      if (!host || !host.net || !host.dgram) {
        throw new Error('Module.fkn = { net, dgram, storage } must be set before _lt_session_create()')
      }
      FKN.debug = !!host.debug
      if (FKN.debug) console.log('[FKN] init')
      FKN.host = host
      FKN.net = host.net
      FKN.dgram = host.dgram
      FKN.storage = host.storage || null
      // { port, server, udp, backlog } from reserveListenPort(), or null when the reservation could
      // not be made and the engine is running on the placeholder port with ephemeral relay sockets
      FKN.prebound = host.prebound || null
      FKN.initialized = true
      if (typeof Module === 'object') Module.__FKN = FKN
      FKN._mcInit()
    },

    // sockaddr_in: u16 family, u16 port (BE), u32 addr (BE), 8 pad; sockaddr_in6: u16 family, u16 port (BE), u32 flowinfo, 16 addr, u32 scope
    readSockaddr(ptr, len) {
      const fam = HEAPU16[ptr >> 1]
      if (fam === 2) {
        const port = (HEAPU8[ptr + 2] << 8) | HEAPU8[ptr + 3]
        const a = HEAPU8[ptr + 4], b = HEAPU8[ptr + 5]
        const c = HEAPU8[ptr + 6], d = HEAPU8[ptr + 7]
        return { family: 'IPv4', port, address: `${a}.${b}.${c}.${d}` }
      }
      if (fam === 10) {
        const port = (HEAPU8[ptr + 2] << 8) | HEAPU8[ptr + 3]
        const bytes = HEAPU8.subarray(ptr + 8, ptr + 24)
        const groups = []
        for (let i = 0; i < 16; i += 2) {
          groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16))
        }
        return { family: 'IPv6', port, address: groups.join(':') }
      }
      return null
    },

    writeSockaddr(ptr, lenPtr, ep) {
      if (!ptr || !ep) return
      const max = lenPtr ? HEAP32[lenPtr >> 2] : 16
      if (ep.family === 'IPv4' && max >= 16) {
        HEAPU16[ptr >> 1] = 2
        HEAPU8[ptr + 2] = (ep.port >> 8) & 0xff
        HEAPU8[ptr + 3] = ep.port & 0xff
        const parts = ep.address.split('.').map(Number)
        HEAPU8[ptr + 4] = parts[0] | 0
        HEAPU8[ptr + 5] = parts[1] | 0
        HEAPU8[ptr + 6] = parts[2] | 0
        HEAPU8[ptr + 7] = parts[3] | 0
        for (let i = 8; i < 16; i++) HEAPU8[ptr + i] = 0
        if (lenPtr) HEAP32[lenPtr >> 2] = 16
      } else if (ep.family === 'IPv6' && max >= 28) {
        HEAPU16[ptr >> 1] = 10
        HEAPU8[ptr + 2] = (ep.port >> 8) & 0xff
        HEAPU8[ptr + 3] = ep.port & 0xff
        HEAP32[(ptr + 4) >> 2] = 0
        const fullGroups = parseIPv6(ep.address)
        for (let i = 0; i < 8; i++) {
          HEAPU8[ptr + 8 + i * 2] = (fullGroups[i] >> 8) & 0xff
          HEAPU8[ptr + 8 + i * 2 + 1] = fullGroups[i] & 0xff
        }
        HEAP32[(ptr + 24) >> 2] = 0
        if (lenPtr) HEAP32[lenPtr >> 2] = 28
      }
    },
  },

  $FKN_socket__deps: ['$FKN'],
  $FKN_socket(domain, type) {
    FKN.init()
    if (FKN.debug) console.log('[FKN] socket(domain=' + domain + ', type=' + type + ')')
    // SOCK_STREAM = 1, SOCK_DGRAM = 2 (Linux values; Emscripten matches)
    const SOCK_TYPE = type & 0xf
    const family = domain === 10 ? 'IPv6' : 'IPv4'
    if (SOCK_TYPE === 1) {
      const fd = FKN.newFd({
        kind: 'tcp-unbound', family, nonblock: false,
        diag: { polled: 0, polledOut: 0, polledIn: 0, dataChunks: 0, sendCalls: 0, recvCalls: 0, connectAt: 0, connectedAt: 0 }
      })
      return fd
    }
    if (SOCK_TYPE === 2) {
      const st = {
        kind: 'udp', family, nonblock: false,
        socket: null, udpRecv: [], reopenAttempts: 0,
      }
      FKN._dbgWorkerUdpPkts = FKN._dbgWorkerUdpPkts || 0
      FKN._dbgWorkerUdpBytes = FKN._dbgWorkerUdpBytes || 0
      if (FKN.debug && !FKN._dbgWorkerUdpStarted) {
        FKN._dbgWorkerUdpStarted = true
        setInterval(() => {
          if (FKN._dbgWorkerUdpPkts || FKN._dbgWorkerUdpBytes) {
            console.log('[fkn-udp-worker] pkts/s=' + FKN._dbgWorkerUdpPkts + ' KiB/s=' + Math.round(FKN._dbgWorkerUdpBytes / 1024))
          }
          FKN._dbgWorkerUdpPkts = 0
          FKN._dbgWorkerUdpBytes = 0
        }, 1000)
      }
      if (FKN.debug && !FKN._dbgJsBusyStarted) {
        FKN._dbgJsBusyStarted = true
        FKN._dbgJsBusyUs = 0
        FKN._dbgJsHandlerCalls = 0
        setInterval(() => {
          if (FKN._dbgJsBusyUs) {
            console.log('[fkn-js] handler_calls/s=' + FKN._dbgJsHandlerCalls
              + ' busy_ms=' + Math.round(FKN._dbgJsBusyUs / 1000)
              + ' avg_us/call=' + Math.round(FKN._dbgJsBusyUs / (FKN._dbgJsHandlerCalls || 1)))
          }
          FKN._dbgJsBusyUs = 0
          FKN._dbgJsHandlerCalls = 0
        }, 1000)
      }
      FKN.attachUdp(st)
      return FKN.newFd(st)
    }
    return -FKN.err.INVAL
  },

  $FKN_connect__deps: ['$FKN'],
  $FKN_connect(fd, addrPtr, addrLen) {
    const st = FKN.fds.get(fd)
    if (!st) return -FKN.err.BADF
    const ep = FKN.readSockaddr(addrPtr, addrLen)
    if (!ep) return -FKN.err.INVAL

    if (st.kind === 'udp') {
      st.remoteAddr = ep.address
      st.remotePort = ep.port
      st.remoteFamily = ep.family
      return 0
    }
    if (st.kind !== 'tcp-unbound') return -FKN.err.INVAL

    // A dial to a stream address is answered with the stream the session holds for it, or refused
    // here: libtorrent redials a peer whose stream is gone, and that dial has nowhere to go.
    const stream = FKN.isStreamAddress(ep)
    const sock = stream
      ? FKN.host.takeStream && FKN.host.takeStream(ep.address)
      : FKN.net.connect({ host: ep.address, port: ep.port })
    if (!sock) return -FKN.err.CONNREFUSED
    st.kind = 'tcp'
    st.socket = sock
    // a stream is open before it is dialled, so it has no 'connect' to wait for, and it keeps the
    // local endpoint bind() gave the fd
    st.connecting = !stream
    st.connected = stream
    st.remoteAddr = ep.address
    st.remotePort = ep.port
    st.remoteFamily = ep.family
    st.diag.connectAt = Date.now()
    st.diag.nonblockAtConnect = st.nonblock

    if (stream) FKN.scheduleTick()
    else sock.on('connect', () => {
      st.connecting = false
      st.connected = true
      st.diag.connectedAt = Date.now()
      try {
        st.localAddr = sock.localAddress
        st.localPort = sock.localPort
        st.localFamily = sock.localFamily
      } catch (e) {}
      FKN.scheduleTick()
    })
    FKN.wireTcp(st, sock)

    return st.nonblock ? -FKN.err.INPROGRESS : 0
  },

  $FKN_bind__deps: ['$FKN'],
  $FKN_bind(fd, addrPtr, addrLen) {
    if (FKN.debug) console.log('[FKN] bind(fd=' + fd + ')')
    const st = FKN.fds.get(fd)
    if (!st) return -FKN.err.BADF
    const ep = FKN.readSockaddr(addrPtr, addrLen)
    if (!ep) return -FKN.err.INVAL
    if (st.kind === 'udp') {
      const pre = FKN.prebound
      if (pre && pre.udp && !pre.udpTaken && ep.port === pre.port) {
        pre.udpTaken = true
        // The socket made at socket() time was never bound; drop it for the one already holding the
        // port. attachUdp reassigns st.socket, which is what disarms the discarded socket's own
        // handlers, so closing it cannot reach back and reopen the socket we just adopted.
        const stale = st.socket
        FKN.attachUdp(st, pre.udp)
        try { if (stale) stale.close() } catch (e) {}
        return 0
      }
      // THE INVARIANT: the shim never names a port to the relay except to reclaim one this same fd
      // already held (attachUdp's reopen). The relay runs with hostNetwork, so its port space is
      // shared by every client of a region, and a named bind is now honoured rather than quietly
      // swapped for an ephemeral one. Naming wrapper.cpp's placeholder makes every client contend
      // one number; naming the reserved port asks for one our own reservation is holding. Both are
      // refused, and a refusal here is silent, so ask for 0 and let 'listening' report what landed.
      // A reopen names only a port this fd held or the announced one, which is what reserve() names.
      st.socket.bind(0, ep.address)
      st.localAddr = ep.address; st.localPort = ep.port; st.localFamily = ep.family
      st.bound = true
      return 0
    }
    if (st.kind === 'tcp-unbound') {
      // Asio calls getsockname inside setup_listener, so expose the bind address before the deferred listen()
      st.pendingBindAddr = ep.address
      st.pendingBindPort = ep.port
      st.family = ep.family
      st.localAddr = ep.address
      st.localPort = ep.port
      st.localFamily = ep.family
      return 0
    }
    return -FKN.err.INVAL
  },

  $FKN_listen__deps: ['$FKN'],
  $FKN_listen(fd) {
    if (FKN.debug) console.log('[FKN] listen(fd=' + fd + ')')
    const st = FKN.fds.get(fd)
    if (!st || st.kind !== 'tcp-unbound') return -FKN.err.INVAL
    const pre = FKN.prebound
    st.kind = 'tcp-listen'
    st.acceptQueue = []
    // A device refusal lasts for this session. An account can arrive later.
    if (pre?.refused) return 0
    if (pre?.authRequired) { FKN.parkListen(st); return 0 }
    const adopt = !!(pre && pre.server && !pre.serverTaken && st.pendingBindPort === pre.port)
    const server = adopt ? pre.server : FKN.net.createServer()
    st.server = server
    // Connections the reserved listener accepted before the session existed. The reservation parks
    // them rather than dropping them, so a peer that dialled during startup still gets served. The
    // splice and the flag both run here, synchronously, so no connection can land in between.
    let backlog = []
    if (adopt) {
      pre.serverTaken = true
      pre.adopted = true
      backlog = pre.backlog.splice(0)
    }
    FKN.wireListener(st, server, adopt && pre.pending ? pre.port : 0)
    // through queueAccepted like any other, so a parked socket is snapshotted the same way; theirs
    // resolved long ago, so each takes the synchronous path
    for (const sock of backlog) FKN.queueAccepted(st, sock)
    if (adopt) {
      // The handlers above will see the answer. A second listen would ask the person twice.
      if (pre.pending) return 0
      // Already listening. Calling listen() again would ask the relay for a port this very socket
      // is holding, which it would refuse, and the granted address is the truth to report onward.
      // 'listening' fired before this fd existed, so wireListener's handler will never run for it
      // and both the address and the liveness flag have to be taken here.
      st.listening = true
      try {
        const a = server.address()
        if (a) { st.localAddr = a.address; st.localPort = a.port; st.localFamily = a.family; st.homePort = a.port }
      } catch (e) {}
      if (st.acceptQueue.length) FKN.scheduleTick()
    } else {
      // see THE INVARIANT in FKN_bind: a port this fd does not already hold is never named
      server.listen(0, st.pendingBindAddr)
    }
    return 0
  },

  $FKN_accept__deps: ['$FKN'],
  $FKN_accept(fd, addrPtr, addrLenPtr) {
    const st = FKN.fds.get(fd)
    if (!st || st.kind !== 'tcp-listen') return -FKN.err.BADF
    const accepted = st.acceptQueue.shift()
    // Counted because its absence is not neutral: with no counter here, "did libtorrent ever call
    // accept?" is unanswerable from outside, and a zero read off stats.accept looks like an answer
    // while meaning nothing. It cost a wrong diagnosis on 2026-08-15.
    if (!accepted) { FKN.stats.acceptEmpty++; return -FKN.err.AGAIN }
    FKN.stats.accept++
    // the endpoints were snapshotted by queueAccepted, which is what guarantees this fd can answer
    // getpeername; reading the getters here would put that back at the mercy of the host's timing
    const { sock, endpoints } = accepted
    const newSt = {
      kind: 'tcp', family: st.family, nonblock: false,
      socket: sock, connected: true,
      ...endpoints,
    }
    const newFd = FKN.newFd(newSt)
    FKN.wireTcp(newSt, sock)
    if (addrPtr && newSt.remoteAddr) {
      FKN.writeSockaddr(addrPtr, addrLenPtr, {
        family: newSt.remoteFamily, address: newSt.remoteAddr, port: newSt.remotePort,
      })
    }
    return newFd
  },

  $FKN_recv__deps: ['$FKN'],
  $FKN_recv(fd, bufPtr, len) {
    FKN.stats.recv++
    {
      const st = FKN.fds.get(fd)
      if (st && st.diag) st.diag.recvCalls++
    }
    const st = FKN.fds.get(fd)
    if (!st) return -FKN.err.BADF
    if (st.error) { const e = st.error; st.error = 0; return -e }
    const r = st.recv
    if (r.total === 0) {
      if (r.fin) return 0
      return -FKN.err.AGAIN
    }
    const need = Math.min(len, r.total)
    let written = 0
    while (written < need && r.chunks.length) {
      const chunk = r.chunks[0]
      const take = Math.min(chunk.length, need - written)
      HEAPU8.set(chunk.subarray(0, take), bufPtr + written)
      if (take === chunk.length) {
        r.chunks.shift()
      } else {
        r.chunks[0] = chunk.subarray(take)
      }
      r.total -= take
      written += take
    }
    FKN.stats.tcpRx += written
    // CRITICAL: data still buffered has to re-arm the tick, otherwise asio waits for a poll edge that never comes
    if (r.total > 0) FKN.scheduleTick()
    return written
  },

  $FKN_recvfrom__deps: ['$FKN'],
  $FKN_recvfrom(fd, bufPtr, len, _f, addrPtr, addrLenPtr) {
    FKN.stats.recvfrom++
    const st = FKN.fds.get(fd)
    if (!st || st.kind !== 'udp') return -FKN.err.BADF
    if (!st.udpRecv.length) return -FKN.err.AGAIN
    const pkt = st.udpRecv.shift()
    const take = Math.min(pkt.data.length, len)
    HEAPU8.set(pkt.data.subarray(0, take), bufPtr)
    if (addrPtr) {
      FKN.writeSockaddr(addrPtr, addrLenPtr, {
        family: pkt.family, address: pkt.address, port: pkt.port,
      })
    }
    FKN.stats.udpRx += take
    return take
  },

  $FKN_send__deps: ['$FKN'],
  $FKN_send(fd, bufPtr, len) {
    FKN.stats.send++
    {
      const st = FKN.fds.get(fd)
      if (st && st.diag) st.diag.sendCalls++
    }
    const st = FKN.fds.get(fd)
    if (!st) {
      FKN.stats._sendBadFd = (FKN.stats._sendBadFd || 0) + 1
      return -FKN.err.BADF
    }
    if (st.kind !== 'tcp' || !st.socket) {
      FKN.stats._sendNotConn = (FKN.stats._sendNotConn || 0) + 1
      return -FKN.err.NOTCONN
    }
    return FKN.writeTcp(st, len, () => HEAPU8.slice(bufPtr, bufPtr + len))
  },

  $FKN_sendto__deps: ['$FKN'],
  $FKN_sendto(fd, bufPtr, len, _f, addrPtr, addrLen) {
    FKN.stats.sendto++
    const st = FKN.fds.get(fd)
    if (!st || st.kind !== 'udp') return -FKN.err.BADF
    return FKN.sendUdp(st, addrPtr, addrLen, len, () => HEAPU8.slice(bufPtr, bufPtr + len))
  },

  $FKN_close__deps: ['$FKN'],
  $FKN_close(fd) {
    FKN.closeFd(fd)
    return 0
  },

  $FKN_getsockname__deps: ['$FKN'],
  $FKN_getsockname(fd, addrPtr, addrLenPtr) {
    const st = FKN.fds.get(fd)
    if (!st || !st.localAddr) return -FKN.err.BADF
    FKN.writeSockaddr(addrPtr, addrLenPtr, {
      family: st.localFamily, address: st.localAddr, port: st.localPort,
    })
    return 0
  },

  $FKN_getpeername__deps: ['$FKN'],
  $FKN_getpeername(fd, addrPtr, addrLenPtr) {
    const st = FKN.fds.get(fd)
    if (!st || !st.remoteAddr) return -FKN.err.NOTCONN
    FKN.writeSockaddr(addrPtr, addrLenPtr, {
      family: st.remoteFamily, address: st.remoteAddr, port: st.remotePort,
    })
    return 0
  },

  // most options don't apply over a WebVPN tunnel: accept everything and forward only the few the underlying polyfill can
  $FKN_setsockopt__deps: ['$FKN'],
  $FKN_setsockopt(fd, level, optname, optvalPtr, optvalLen) {
    const st = FKN.fds.get(fd)
    if (!st) return -FKN.err.BADF
    if (!st.socket) return 0
    if (level === 6 && optname === 1 && st.socket.setNoDelay) {
      const on = optvalLen >= 4 ? HEAP32[optvalPtr >> 2] : 1
      try { st.socket.setNoDelay(!!on) } catch (e) {}
      return 0
    }
    if (level === 1 && optname === 9 && st.socket.setKeepAlive) {
      const on = optvalLen >= 4 ? HEAP32[optvalPtr >> 2] : 1
      try { st.socket.setKeepAlive(!!on) } catch (e) {}
      return 0
    }
    return 0
  },

  $FKN_getsockopt__deps: ['$FKN'],
  $FKN_getsockopt(fd, level, optname, optvalPtr, optvalLenPtr) {
    const st = FKN.fds.get(fd)
    if (!st) return -FKN.err.BADF
    if (level === 1 && optname === 4) {
      const err = st.error || 0
      st.error = 0
      HEAP32[optvalPtr >> 2] = err
      HEAP32[optvalLenPtr >> 2] = 4
      return 0
    }
    HEAP32[optvalPtr >> 2] = 0
    HEAP32[optvalLenPtr >> 2] = 4
    return 0
  },

  // F_GETFL = 3, F_SETFL = 4, O_NONBLOCK = 0x800
  $FKN_fcntl__deps: ['$FKN'],
  $FKN_fcntl(fd, cmd, arg) {
    const st = FKN.fds.get(fd)
    if (!st) return -FKN.err.BADF
    if (cmd === 3) return st.nonblock ? 0x800 : 0
    if (cmd === 4) { st.nonblock = !!(arg & 0x800); return 0 }
    return 0
  },

  // pollfd: { i32 fd, i16 events, i16 revents } -> 8 bytes; POLLIN=1, POLLOUT=4, POLLERR=8, POLLHUP=16
  $FKN_poll__deps: ['$FKN'],
  $FKN_poll(fdsPtr, nfds) {
    FKN.stats.poll++
    FKN.stats.pollCalls += nfds
    let ready = 0
    for (let i = 0; i < nfds; i++) {
      const off = fdsPtr + i * 8
      const fd = HEAP32[off >> 2]
      const events = HEAP16[(off + 4) >> 1]
      let revents = 0
      const st = FKN.fds.get(fd)
      if (!st) {
        revents = 0x20 /* POLLNVAL */
      } else {
        if ((events & 1) && (
          (st.kind === 'tcp' && (st.recv.total > 0 || st.recv.fin)) ||
          (st.kind === 'udp' && st.udpRecv.length > 0) ||
          (st.kind === 'tcp-listen' && st.acceptQueue.length > 0)
        )) revents |= 1
        if ((events & 4) && (
          (st.kind === 'tcp' && st.connected && !st.sendBlocked) ||
          (st.kind === 'udp' && !st.dead)
        )) revents |= 4
        if (st.error) revents |= 8
        if (st.kind === 'tcp') {
          if (st.connected) FKN.stats._tcpPolledConnected = (FKN.stats._tcpPolledConnected || 0) + 1
          else FKN.stats._tcpPolledConnecting = (FKN.stats._tcpPolledConnecting || 0) + 1
          if (events & 4) FKN.stats._tcpPolledOut = (FKN.stats._tcpPolledOut || 0) + 1
          if (events & 1) FKN.stats._tcpPolledIn = (FKN.stats._tcpPolledIn || 0) + 1
          if (st.diag) {
            st.diag.polled++
            if (events & 4) st.diag.polledOut++
            if (events & 1) st.diag.polledIn++
          }
        }
      }
      HEAP16[(off + 6) >> 1] = revents
      if (revents) ready++
    }
    FKN.stats.pollReady += ready
    return ready
  },

  // the C++ side calls js_disk_* via extern "C", so these names are a contract
  js_disk_new_storage__deps: ['$FKN'],
  js_disk_new_storage(id, savePathPtr, fileListPtr, fileListLen) {
    if (!FKN.storage) return
    const savePath = UTF8ToString(savePathPtr)
    const json = UTF8ToString(fileListPtr, fileListLen)
    let files = []
    try { files = JSON.parse(json) } catch (e) {}
    Promise.resolve(FKN.storage.onNewStorage(id, savePath, files))
      .catch((e) => console.error('[fkn] onNewStorage error', e))
  },

  js_disk_remove_storage__deps: ['$FKN'],
  js_disk_remove_storage(id) {
    if (!FKN.storage) return
    Promise.resolve(FKN.storage.onRemoveStorage(id))
      .catch((e) => console.error('[fkn] onRemoveStorage error', e))
  },

  js_schedule_tick__deps: ['$FKN'],
  js_schedule_tick() { FKN.scheduleTick() },

  js_disk_read__deps: ['$FKN'],
  js_disk_read(id, jobLo, jobHi, fileIdx, offsetLo, offsetHi, len) {
    FKN.stats.diskRead++
    const offset = (offsetLo >>> 0) + offsetHi * 0x100000000
    if (!FKN.storage) {
      // mirror libtorrent's built-in disabled_disk_io: returning EINVAL instead makes libtorrent retry forever
      const ptr = _malloc(len)
      HEAPU8.fill(0, ptr, ptr + len)
      Module._lt_disk_complete_read(jobLo, jobHi, ptr, len, 0)
      return
    }
    const onBytes = (bytes) => {
      // the disk_buffer_holder owns this buffer and lt_disk_complete_read schedules its free()
      const ptr = _malloc(bytes.length)
      HEAPU8.set(bytes, ptr)
      Module._lt_disk_complete_read(jobLo, jobHi, ptr, bytes.length, 0)
    }
    const onErr = (e) => {
      if (e?.name !== 'AbortError') console.error('[fkn] disk read error', e)
      Module._lt_disk_complete_read(jobLo, jobHi, 0, 0, e.errno || FKN.err.IO)
      FKN.scheduleTick()
    }
    let result
    try { result = FKN.storage.read(id, fileIdx, offset, len) }
    catch (e) { onErr(e); return }
    if (result && typeof result.then === 'function') {
      result.then(onBytes, onErr).then(() => FKN.scheduleTick())
    } else {
      onBytes(result)
    }
  },

  js_disk_write__deps: ['$FKN'],
  js_disk_write(id, jobLo, jobHi, fileIdx, offsetLo, offsetHi, dataPtr, len) {
    FKN.stats.diskWrite++
    const offset = (offsetLo >>> 0) + offsetHi * 0x100000000
    if (!FKN.storage) {
      Module._lt_disk_complete_write(jobLo, jobHi, 0)
      return
    }
    // the copy must live independent of WASM heap reuse
    const bytes = HEAPU8.slice(dataPtr, dataPtr + len)
    const onErr = (e) => {
      Module._lt_disk_complete_write(jobLo, jobHi, e?.errno || FKN.err.IO)
      FKN.scheduleTick()
    }
    let result
    try { result = FKN.storage.write(id, fileIdx, offset, bytes) }
    catch (e) { onErr(e); return }
    if (result && typeof result.then === 'function') {
      result.then(
        () => { Module._lt_disk_complete_write(jobLo, jobHi, 0); FKN.scheduleTick() },
        onErr,
      )
    } else {
      Module._lt_disk_complete_write(jobLo, jobHi, 0)
    }
  },

  js_disk_release__deps: ['$FKN'],
  js_disk_release(id, jobLo, jobHi) {
    const finish = () => { Module._lt_disk_complete_simple(jobLo, jobHi); FKN.scheduleTick() }
    if (!FKN.storage || !FKN.storage.release) { finish(); return }
    Promise.resolve(FKN.storage.release(id)).then(finish, finish)
  },

  js_disk_check__deps: ['$FKN'],
  js_disk_check(id, jobLo, jobHi) {
    if (!FKN.storage || !FKN.storage.check) {
      Module._lt_disk_complete_status(jobLo, jobHi, 0, 0); FKN.scheduleTick(); return
    }
    Promise.resolve(FKN.storage.check(id))
      .then((st) => { Module._lt_disk_complete_status(jobLo, jobHi, st | 0, 0); FKN.scheduleTick() })
      .catch((e) => { Module._lt_disk_complete_status(jobLo, jobHi, 0, e.errno || FKN.err.IO); FKN.scheduleTick() })
  },

  js_disk_move__deps: ['$FKN'],
  js_disk_move(id, jobLo, jobHi, newPathPtr) {
    const newPath = UTF8ToString(newPathPtr)
    /**
     * status_t comes FIRST in libtorrent's reading of the result, so it decides the outcome on its
     * own: torrent::on_storage_moved treats no_error and need_full_check as
     * success and adopts `path` as the new save path, consulting the error only in the else branch.
     * Reporting an errno alongside status 0 therefore records a move that never happened.
     * Values are storage_defs.hpp:65-71: 0 no_error, 1 fatal_disk_error.
     */
    const finish = (err, status) => {
      const ptr = stringToNewUTF8(newPath)
      Module._lt_disk_complete_move(jobLo, jobHi, ptr, status, err || 0)
      _free(ptr); FKN.scheduleTick()
    }
    // A backend with no move hook has not moved anything. Saying otherwise makes libtorrent record
    // the new save path over data still sitting at the old one, and every later read misses.
    if (!FKN.storage || !FKN.storage.move) { finish(FKN.err.NOSYS, 1); return }
    Promise.resolve(FKN.storage.move(id, newPath)).then(() => finish(0, 0), (e) => finish(e.errno || FKN.err.IO, 1))
  },

  js_disk_delete__deps: ['$FKN'],
  js_disk_delete(id, jobLo, jobHi, flags) {
    const finish = (err) => { Module._lt_disk_complete_delete(jobLo, jobHi, err || 0); FKN.scheduleTick() }
    if (!FKN.storage || !FKN.storage.deleteFiles) { finish(0); return }
    Promise.resolve(FKN.storage.deleteFiles(id, flags)).then(() => finish(0), (e) => finish(e.errno || FKN.err.IO))
  },

  js_disk_rename__deps: ['$FKN'],
  js_disk_rename(id, jobLo, jobHi, fileIdx, newNamePtr) {
    const newName = UTF8ToString(newNamePtr)
    const finish = (err) => {
      const ptr = stringToNewUTF8(newName)
      Module._lt_disk_complete_rename(jobLo, jobHi, ptr, err || 0)
      _free(ptr); FKN.scheduleTick()
    }
    // Same reasoning as js_disk_move: a backend with no rename hook has renamed nothing, and
    // libtorrent would otherwise record the new name and then look for a file that is not there.
    if (!FKN.storage || !FKN.storage.rename) { finish(FKN.err.NOSYS); return }
    Promise.resolve(FKN.storage.rename(id, fileIdx, newName)).then(() => finish(0), (e) => finish(e.errno || FKN.err.IO))
  },

  js_disk_stop__deps: ['$FKN'],
  js_disk_stop(id, jobLo, jobHi) {
    const finish = () => { Module._lt_disk_complete_simple(jobLo, jobHi); FKN.scheduleTick() }
    if (!FKN.storage || !FKN.storage.stop) { finish(); return }
    Promise.resolve(FKN.storage.stop(id)).then(finish, finish)
  },

  __syscall_socket__deps: ['$FKN', '$FKN_socket'],
  __syscall_socket: function(domain, type, _protocol) { return FKN_socket(domain, type) },

  __syscall_connect__deps: ['$FKN', '$FKN_connect'],
  __syscall_connect: function(fd, addr, addrLen) {
    if (!FKN.fds.has(fd)) return -FKN.err.BADF
    return FKN_connect(fd, addr, addrLen)
  },

  __syscall_bind__deps: ['$FKN', '$FKN_bind'],
  __syscall_bind: function(fd, addr, addrLen) {
    if (!FKN.fds.has(fd)) return -FKN.err.BADF
    return FKN_bind(fd, addr, addrLen)
  },

  __syscall_listen__deps: ['$FKN', '$FKN_listen'],
  __syscall_listen: function(fd, backlog) {
    if (!FKN.fds.has(fd)) return -FKN.err.BADF
    return FKN_listen(fd, backlog)
  },

  __syscall_accept4__deps: ['$FKN', '$FKN_accept'],
  __syscall_accept4: function(fd, addr, addrLen, _flags) {
    if (!FKN.fds.has(fd)) return -FKN.err.BADF
    return FKN_accept(fd, addr, addrLen)
  },

  __syscall_recvfrom__deps: ['$FKN', '$FKN_recv', '$FKN_recvfrom'],
  __syscall_recvfrom: function(fd, buf, len, flags, addr, addrLen) {
    const st = FKN.fds.get(fd)
    if (!st) return -FKN.err.BADF
    return st.kind === 'udp'
      ? FKN_recvfrom(fd, buf, len, flags, addr, addrLen)
      : FKN_recv(fd, buf, len, flags)
  },

  // Boost.Asio uses sendmsg on Emscripten for every TCP write; without an override Emscripten's default fails with ENOSYS
  // musl msghdr layout (32-bit): msg_name@0, msg_namelen@4, msg_iov@8, msg_iovlen@12, msg_control@16, msg_controllen@20, msg_flags@24; iovec: iov_base@0, iov_len@4
  __syscall_sendmsg__deps: ['$FKN', '$FKN_send', '$FKN_sendto'],
  __syscall_sendmsg: function(fd, msgPtr, _flags) {
    const st = FKN.fds.get(fd)
    if (!st) {
      if (FKN.stats._unknownSendmsg === undefined) FKN.stats._unknownSendmsg = 0
      FKN.stats._unknownSendmsg++
      return -FKN.err.BADF
    }
    if (st.kind === 'tcp') FKN.stats._tcpSendmsgCalls = (FKN.stats._tcpSendmsgCalls || 0) + 1
    const namePtr   = HEAPU32[(msgPtr +  0) >> 2]
    const nameLen   = HEAPU32[(msgPtr +  4) >> 2]
    const iovPtr    = HEAPU32[(msgPtr +  8) >> 2]
    const iovLen    = HEAPU32[(msgPtr + 12) >> 2]
    let total = 0
    if (iovLen === 1) {
      const iovBase = HEAPU32[(iovPtr + 0) >> 2]
      const iovL    = HEAPU32[(iovPtr + 4) >> 2]
      if (st.kind === 'udp') {
        return FKN_sendto(fd, iovBase, iovL, 0, namePtr || 0, nameLen || 0)
      }
      return FKN_send(fd, iovBase, iovL, 0)
    }
    // stitch JS-side rather than via _malloc, which can grow the heap and detach HEAPU8/HEAPU32
    const iovs = []
    for (let i = 0; i < iovLen; i++) {
      const base = HEAPU32[(iovPtr + i * 8 + 0) >> 2]
      const len  = HEAPU32[(iovPtr + i * 8 + 4) >> 2]
      iovs.push({ base, len })
      total += len
    }
    const merge = () => {
      const merged = new Uint8Array(total)
      let mOff = 0
      for (const { base, len } of iovs) {
        merged.set(HEAPU8.subarray(base, base + len), mOff)
        mOff += len
      }
      return merged
    }
    if (st.kind === 'udp') {
      FKN.stats.sendto++
      return FKN.sendUdp(st, namePtr, nameLen, total, merge)
    }
    FKN.stats.send++
    if (st.diag) st.diag.sendCalls++
    if (!st.socket) return -FKN.err.NOTCONN
    return FKN.writeTcp(st, total, merge)
  },

  __syscall_sendto__deps: ['$FKN', '$FKN_send', '$FKN_sendto'],
  __syscall_sendto: function(fd, buf, len, flags, addr, addrLen) {
    const st = FKN.fds.get(fd)
    if (!st) return -FKN.err.BADF
    return st.kind === 'udp'
      ? FKN_sendto(fd, buf, len, flags, addr, addrLen)
      : FKN_send(fd, buf, len, flags)
  },

  __syscall_getsockname__deps: ['$FKN', '$FKN_getsockname'],
  __syscall_getsockname: function(fd, addr, addrLen) {
    if (!FKN.fds.has(fd)) return -FKN.err.BADF
    return FKN_getsockname(fd, addr, addrLen)
  },

  __syscall_getpeername__deps: ['$FKN', '$FKN_getpeername'],
  __syscall_getpeername: function(fd, addr, addrLen) {
    if (!FKN.fds.has(fd)) return -FKN.err.BADF
    return FKN_getpeername(fd, addr, addrLen)
  },

  __syscall_setsockopt__deps: ['$FKN', '$FKN_setsockopt'],
  __syscall_setsockopt: function(fd, level, optname, optval, optlen) {
    if (!FKN.fds.has(fd)) return -FKN.err.BADF
    return FKN_setsockopt(fd, level, optname, optval, optlen)
  },

  __syscall_getsockopt__deps: ['$FKN', '$FKN_getsockopt'],
  __syscall_getsockopt: function(fd, level, optname, optval, optlenPtr) {
    if (!FKN.fds.has(fd)) return -FKN.err.BADF
    return FKN_getsockopt(fd, level, optname, optval, optlenPtr)
  },

  __syscall_poll__deps: ['$FKN', '$FKN_poll'],
  __syscall_poll: function(fdsPtr, nfds, _timeout) {
    return FKN_poll(fdsPtr, nfds, 0)
  },

  // Boost.Asio's reactor on Emscripten is the SELECT reactor, and Emscripten's own select doesn't know our fake fds
  // fd_set bit arrays: fd N = byte N>>3, bit N&7, valid on little-endian wasm regardless of NFDBITS word size
  __syscall__newselect__deps: ['$FKN'],
  __syscall__newselect: function(nfds, readPtr, writePtr, exceptPtr, _timeoutPtr) {
    FKN.stats.poll++
    if (nfds < 0) nfds = 0
    if (nfds > 4096) nfds = 4096
    const getBit = (ptr, fd) => ptr ? ((HEAPU8[ptr + (fd >>> 3)] >>> (fd & 7)) & 1) : 0
    const setBit = (ptr, fd) => { if (ptr) HEAPU8[ptr + (fd >>> 3)] |= (1 << (fd & 7)) }
    const wantR = [], wantW = [], wantE = []
    for (let fd = 0; fd < nfds; fd++) {
      if (getBit(readPtr, fd)) wantR.push(fd)
      if (getBit(writePtr, fd)) wantW.push(fd)
      if (getBit(exceptPtr, fd)) wantE.push(fd)
    }
    const nbytes = (nfds + 7) >>> 3
    for (let i = 0; i < nbytes; i++) {
      if (readPtr) HEAPU8[readPtr + i] = 0
      if (writePtr) HEAPU8[writePtr + i] = 0
      if (exceptPtr) HEAPU8[exceptPtr + i] = 0
    }
    const readable = (st) => st && (
      (st.kind === 'tcp' && (st.recv.total > 0 || st.recv.fin)) ||
      (st.kind === 'udp' && st.udpRecv.length > 0) ||
      (st.kind === 'tcp-listen' && st.acceptQueue.length > 0)
    )
    // A udp fd waiting for its replacement socket answers sendto with EAGAIN, and libtorrent then
    // waits for writable before uTP sends again: reported writable, one tick made 3.1 million sendto
    // calls in 4 s. reopenUdp schedules a tick once the socket is back.
    const writable = (st) => st && (
      (st.kind === 'tcp' && st.connected && !st.sendBlocked) ||
      (st.kind === 'udp' && !st.dead)
    )
    let total = 0
    for (const fd of wantR) { const st = FKN.fds.get(fd); if (readable(st) || (st && st.error)) { setBit(readPtr, fd); total++ } }
    for (const fd of wantW) { const st = FKN.fds.get(fd); if (writable(st) || (st && st.error)) { setBit(writePtr, fd); total++ } }
    for (const fd of wantE) { const st = FKN.fds.get(fd); if (st && st.error) { setBit(exceptPtr, fd); total++ } }
    FKN.stats.pollReady += total
    return total
  },

  __syscall_fcntl64__deps: ['$FKN', '$FKN_fcntl'],
  __syscall_fcntl64: function(fd, cmd, varargs) {
    if (!FKN.fds.has(fd)) return -FKN.err.BADF
    const arg = (cmd === 4) ? HEAP32[varargs >> 2] : 0
    return FKN_fcntl(fd, cmd, arg)
  },

  // FKN sockets are NOT Emscripten FS streams, so the default __syscall_ioctl throws ErrnoError(EBADF) per call, which burned ~70% of the worker's CPU on Firefox
  // musl's first-write ioctl(1, TIOCGWINSZ) probe must return 0 or stdout goes fully buffered
  __syscall_ioctl__deps: ['$FKN'],
  __syscall_ioctl: function(fd, op, varargs) {
    const st = FKN.fds.get(fd)
    if (!st) return (fd <= 2 && op === 0x5413) ? 0 : -FKN.err.BADF
    FKN.stats.ioctl++
    // FIONREAD (0x541B): bytes available to read, written to the int* argp
    if (op === 0x541B) {
      const avail = st.kind === 'tcp'
        ? st.recv.total
        : st.kind === 'udp'
          ? (st.udpRecv.length ? st.udpRecv[0].data.length : 0)
          : 0
      const argp = HEAP32[varargs >> 2]
      if (argp) HEAP32[argp >> 2] = avail
      return 0
    }
    // FIONBIO (0x5421): set/clear non-blocking from the int* argp
    if (op === 0x5421) {
      const argp = HEAP32[varargs >> 2]
      st.nonblock = !!(argp ? HEAP32[argp >> 2] : 0)
      return 0
    }
    return 0
  },

  // async DNS bridge kicked off by resolver.cpp: the C++ resolver parks the pending callback in m_callbacks until Module._lt_dns_complete(host, ip_csv) fires with a comma-separated IP list, empty string meaning failure
  js_resolver_async__deps: ['$FKN'],
  js_resolver_async: function(hostPtr, wantV6) {
    if (!FKN.initialized) FKN.init()
    FKN.stats.dnsReq++
    const hostname = UTF8ToString(hostPtr)
    const family = wantV6 ? 6 : 4
    const finish = (ipCsv) => {
      FKN.stats.dnsDone++
      const hPtr = stringToNewUTF8(hostname)
      const cPtr = stringToNewUTF8(ipCsv || '')
      Module._lt_dns_complete(hPtr, cPtr)
      _free(hPtr); _free(cPtr)
      FKN.scheduleTick()
    }
    const fknLookup = FKN.host && FKN.host.dnsLookup
    if (fknLookup) {
      Promise.resolve(fknLookup(hostname, { family }))
        .then((r) => {
          if (!r) return finish('')
          const ips = Array.isArray(r) ? r : [r]
          finish(ips.map((x) => x.address).join(','))
        })
        .catch(() => finish(''))
      return
    }
    const rrType = wantV6 ? 'AAAA' : 'A'
    fetch('https://1.1.1.1/dns-query?name=' + encodeURIComponent(hostname) + '&type=' + rrType,
          { headers: { 'Accept': 'application/dns-json' } })
      .then((r) => r.ok ? r.json() : null)
      .then((j) => {
        if (!j) return finish('')
        const t = wantV6 ? 28 : 1
        const ips = (j.Answer || []).filter((a) => a.type === t).map((a) => a.data)
        finish(ips.join(','))
      })
      .catch(() => finish(''))
  },

  fd_close__deps: ['$FKN', '$FKN_close', '$FS', '$SYSCALLS'],
  fd_close: function(fd) {
    if (FKN.fds.has(fd)) return FKN_close(fd)
    try {
      const stream = SYSCALLS.getStreamFromFD(fd)
      FS.close(stream)
      return 0
    } catch (e) {
      if (typeof FS === 'undefined' || e.name !== 'ErrnoError') throw e
      return e.errno
    }
  },

  __syscall_close__deps: ['$FKN', '$FKN_close'],
  __syscall_close: function(fd) {
    if (FKN.fds.has(fd)) return FKN_close(fd)
    return 0
  },
})

// minimal - handles "::" expansion; the host normalises with ip-address before we see it
function parseIPv6(addr) {
  if (addr.indexOf('::') !== -1) {
    const [head, tail] = addr.split('::')
    const h = head ? head.split(':').map((x) => parseInt(x, 16)) : []
    const t = tail ? tail.split(':').map((x) => parseInt(x, 16)) : []
    const fill = 8 - h.length - t.length
    return h.concat(new Array(fill).fill(0)).concat(t)
  }
  return addr.split(':').map((x) => parseInt(x, 16))
}
