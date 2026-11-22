FROM emscripten/emsdk:4.0.3 AS build

ARG MAKEFLAGS="-j4"

# Build tooling only - the source (incl. the libtorrent submodule) is mounted at
# /build by docker-compose, and `make dist` applies the patch series + runs
# emcmake there. Nothing is baked in, so editing src/*.cpp just needs a re-run,
# and the submodule's .git gitlink resolves (it's mounted, not COPYied - copying
# it breaks the gitlink and `git apply` dies with exit 128).
RUN apt-get update && \
  apt-get install -y --no-install-recommends ninja-build curl ca-certificates git perl make && \
  rm -rf /var/lib/apt/lists/*

# Boost is header-only for what libtorrent uses (asio + system + intrusive). We
# need a C++17-clean Boost: >=1.81 dropped std::unary_function, which emsdk
# 4.0.3's libc++ (clang 21) removed with no escape hatch. Drop the headers INTO
# the emscripten sysroot so emcc finds them natively - NOT via -I/usr/include,
# which would shadow the cross sysroot's own libc headers (host glibc <stdint.h>
# leaks → "bits/libc-header-start.h not found").
ARG BOOST_VERSION=1.84.0
RUN BV_US=$(echo "$BOOST_VERSION" | tr . _) && \
    curl -fsSL "https://archives.boost.io/release/${BOOST_VERSION}/source/boost_${BV_US}.tar.bz2" -o /tmp/boost.tar.bz2 && \
    tar xf /tmp/boost.tar.bz2 -C /tmp && \
    cp -r "/tmp/boost_${BV_US}/boost" "${EMSDK}/upstream/emscripten/cache/sysroot/include/" && \
    rm -rf /tmp/boost.tar.bz2 "/tmp/boost_${BV_US}"

# Static OpenSSL 3.5 LTS for HTTPS tracker announces (TLS 1.2/1.3 over FKN TCP sockets).
# Installed into the Emscripten sysroot beside Boost so CMake links -lssl -lcrypto natively.
ARG OPENSSL_VERSION=3.5.0
RUN curl -fsSL "https://github.com/openssl/openssl/releases/download/openssl-${OPENSSL_VERSION}/openssl-${OPENSSL_VERSION}.tar.gz" -o /tmp/openssl.tar.gz && \
    tar xf /tmp/openssl.tar.gz -C /tmp && \
    cd "/tmp/openssl-${OPENSSL_VERSION}" && \
    python3 -c 'from pathlib import Path; p = Path("providers/implementations/rands/seeding/rand_unix.c"); s = p.read_text(); needle = "#  elif defined(__wasi__)"; assert needle in s; patch = "#  elif defined(__EMSCRIPTEN__)\n    {\n        unsigned char *p = (unsigned char *)buf;\n        size_t rem = buflen;\n        while (rem > 0) {\n            size_t chunk = rem > 256 ? 256 : rem;\n            if (getentropy(p, chunk) != 0)\n                return -1;\n            p += chunk;\n            rem -= chunk;\n        }\n        return (ssize_t)buflen;\n    }\n" + needle; p.write_text(s.replace(needle, patch, 1))' && \
    CC=emcc CXX=em++ AR=emar RANLIB=emranlib ./Configure linux-generic32 \
      --prefix="${EMSDK}/upstream/emscripten/cache/sysroot" \
      --libdir=lib \
      no-asm no-threads no-shared no-dso no-engine no-apps no-docs no-tests \
      no-ui-console no-afalgeng no-comp no-srp no-psk no-cms no-ts no-ocsp no-ct \
      no-quic no-legacy no-dsa no-ec2m no-srtp no-scrypt no-siphash no-siv \
      no-cmp no-http no-nextprotoneg no-rfc3779 no-ssl-trace \
      no-argon2 no-ocb no-slh-dsa no-ml-dsa no-ml-kem \
      no-gost no-aria no-bf no-blake2 no-camellia no-cast no-des no-idea \
      no-md2 no-md4 no-mdc2 no-rc2 no-rc4 no-rc5 no-rmd160 no-seed \
      no-sm2 no-sm3 no-sm4 no-whirlpool no-ssl3 no-tls1 no-tls1_1 no-dtls \
      --with-rand-seed=getrandom \
      -Os -DOPENSSL_NO_SECURE_MEMORY && \
    make -j"$(nproc)" CROSS_COMPILE="" build_libs && \
    make CROSS_COMPILE="" install_dev && \
    rm -rf /tmp/openssl.tar.gz "/tmp/openssl-${OPENSSL_VERSION}"

# Embed Mozilla/Debian root CAs as a C byte array because Emscripten's MEMFS has no /etc/ssl/certs.
RUN python3 -c 'import os, pathlib; pem = pathlib.Path("/etc/ssl/certs/ca-certificates.crt").read_bytes(); lines = ["static const unsigned char FKN_CA_BUNDLE_PEM[] = {"] + ["  " + ", ".join(str(b) for b in pem[i:i+16]) + "," for i in range(0, len(pem), 16)] + ["  0", "};", f"static const unsigned long FKN_CA_BUNDLE_PEM_LEN = {len(pem)}UL;"]; pathlib.Path(os.environ["EMSDK"] + "/upstream/emscripten/cache/sysroot/include/fkn_ca_bundle.h").write_text("\n".join(lines) + "\n")'

# Emscripten's tools override 'llvm-*'. (emcmake also sets the toolchain, but
# these keep plain make/cmake invocations honest too.)
ENV CC=emcc CXX=em++ AR=emar NM=emnm RANLIB=emranlib

# The mounted repo is owned by the host user; let git operate on it regardless.
RUN git config --system --add safe.directory '*'

WORKDIR /build
