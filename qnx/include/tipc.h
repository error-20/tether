/*
 * tipc: thin wrapper over QNX native message passing (name_attach, MsgReceive,
 * MsgReply, MsgSend, pulses, timer pulses). On QNX it maps 1:1 to the kernel
 * calls; on a POSIX host (unit and integration tests) it is emulated with
 * UNIX datagram sockets so the same process code runs in CI.
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef TIPC_H
#define TIPC_H

#include <stdint.h>
#include <stddef.h>

typedef struct tipc_srv tipc_srv_t;

typedef struct {
    int is_pulse;   /* 1: pulse (code/value valid), 0: message (rcvid valid) */
    int code;
    int value;
    int rcvid;
    int pid;        /* sender pid (QNX), -1 on host */
    int euid;       /* sender effective uid (QNX), -1 on host */
} tipc_info_t;

tipc_srv_t *tipc_server(const char *name);
/* Blocks. Returns bytes received for a message, 0 for a pulse, -1 on error.
 * Kernel/connect messages are handled internally and never returned. */
int  tipc_recv(tipc_srv_t *s, void *buf, size_t len, tipc_info_t *info);
int  tipc_reply(tipc_srv_t *s, int rcvid, const void *buf, size_t len);
int  tipc_error(tipc_srv_t *s, int rcvid, int err);
/* Periodic timer that delivers pulse `code` to this server at `prio`. */
int  tipc_timer(tipc_srv_t *s, uint64_t period_ns, int code, int prio);
void tipc_server_close(tipc_srv_t *s);

int  tipc_connect(const char *name);              /* -1 if the server is absent */
int  tipc_send(int coid, const void *msg, size_t slen, void *rep, size_t rlen);
int  tipc_pulse(int coid, int code, int value);
void tipc_close(int coid);

/* ---- real-time helpers (rt.c) ---- */
int  rt_fifo(int prio);                                  /* SCHED_FIFO for the calling thread */
int  rt_sporadic(int prio, int low_prio, unsigned budget_us, unsigned period_us, int max_repl);
int  rt_runmask(unsigned mask);                          /* ThreadCtl(_NTO_TCTL_RUNMASK) */
int  rt_ncpu(void);
int  rt_lock_memory(void);
int  rt_drop_privileges(int uid);                        /* setgid/setuid after init */
void rt_describe(char *buf, size_t len);                 /* "FIFO 50 runmask 0x2" */

/* logging */
void tlog_init(const char *name);
void tlog(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

#endif
