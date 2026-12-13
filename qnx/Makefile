# Tether build.
#
#   make qnx     cross-compile for QNX 8.0 x86_64 with qcc (source qnxsdp-env.sh first)
#   make host    build for the Linux host (POSIX emulation of message passing)
#   make test    build and run the unit tests on the host
#
# SPDX-License-Identifier: Apache-2.0

TARGET ?= host
ifeq ($(TARGET),qnx)
  CC      := qcc -Vgcc_ntox86_64
  OUT     := build/qnx-x86_64
  LDLIBS  := -lm -lsocket -lssl -lcrypto
else
  CC      ?= gcc
  OUT     := build/host
  LDLIBS  := -lm -lpthread -lssl -lcrypto
endif

CFLAGS  := -std=gnu11 -O2 -g -Wall -Wextra -Wno-unused-parameter -Iinclude -D_GNU_SOURCE
CORE    := src/core/tether_core.c src/core/tether_chain.c
COMMON  := src/common/tipc.c src/common/rt.c src/common/evq.c src/common/latclient.c src/common/udp.c src/common/tlschan.c

BINS := tether-vehicle tether-envelope tether-mrm tether-latency tether-recorder \
        tether-link tether-video tether-ctl tether-verify tether-rtbench test_core

all: $(addprefix $(OUT)/,$(BINS))

$(OUT)/tether-vehicle:  src/vehicle/main.c  $(CORE) $(COMMON)
$(OUT)/tether-envelope: src/envelope/main.c $(CORE) $(COMMON)
$(OUT)/tether-mrm:      src/mrm/main.c      $(CORE) $(COMMON)
$(OUT)/tether-latency:  src/latency/main.c  $(CORE) $(COMMON)
$(OUT)/tether-recorder: src/recorder/main.c $(CORE) $(COMMON)
$(OUT)/tether-link:     src/link/main.c     $(CORE) $(COMMON)
$(OUT)/tether-video:    src/video/main.c    $(CORE) $(COMMON)
$(OUT)/tether-ctl:      src/tools/tether_ctl.c    $(CORE) $(COMMON)
$(OUT)/tether-verify:   src/tools/tether_verify.c $(CORE) $(COMMON)
$(OUT)/tether-rtbench:  src/tools/tether_rtbench.c $(CORE) $(COMMON)
$(OUT)/test_core:       tests/test_core.c   $(CORE) $(COMMON)

$(OUT)/%: | $(OUT)
	$(CC) $(CFLAGS) -o $@ $(filter %.c,$^) $(LDLIBS)

$(OUT):
	mkdir -p $@

$(addprefix $(OUT)/,$(BINS)): include/tether.h include/tipc.h include/evq.h include/latclient.h include/udp.h include/tlschan.h

qnx:
	$(MAKE) TARGET=qnx

host:
	$(MAKE) TARGET=host

test: host
	./build/host/test_core

clean:
	rm -rf build

.PHONY: all qnx host test clean
