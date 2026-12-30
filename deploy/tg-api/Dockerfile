# syntax=docker/dockerfile:1
# Telegram's own Bot API server, built from its source at one commit. With it the bot
# receives files up to 2 GB instead of 20 MB.
ARG BASE_IMAGE=ubuntu:24.04

FROM ${BASE_IMAGE} AS build
ARG TG_API_REF=5df614c91dab8662cfbb24a501ec89949fdcfebb
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates git cmake make g++ gperf libssl-dev zlib1g-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git init -q . \
 && git remote add origin https://github.com/tdlib/telegram-bot-api.git \
 && git fetch -q --depth 1 origin "${TG_API_REF}" \
 && git checkout -q FETCH_HEAD \
 && git submodule update -q --init --recursive --depth 1
# One compiler at a time for each 2 GB of memory: the library's largest files need that much.
RUN jobs="$(awk -v cores="$(nproc)" '/MemAvailable/ { byMemory = int($2 / 2097152); if (byMemory < 1) byMemory = 1; print (byMemory < cores ? byMemory : cores) }' /proc/meminfo)" \
 && cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/opt/tg-api \
 && cmake --build build --target install -j "${jobs}"

FROM ${BASE_IMAGE}
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates libssl3t64 zlib1g \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 relspot \
 && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /tmp --shell /usr/sbin/nologin relspot
COPY --from=build /opt/tg-api/bin/telegram-bot-api /usr/local/bin/telegram-bot-api
USER 10001:10001
ENTRYPOINT ["telegram-bot-api"]
