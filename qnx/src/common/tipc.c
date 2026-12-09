/*
 * tipc implementation: QNX native message passing, or POSIX emulation.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

#include "tipc.h"
#include "tether.h"
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <pthread.h>
#include <signal.h>

static char g_logname[32] = "tether";

void tlog_init(const char *name)
{
    snprintf(g_logname, sizeof(g_logname), "%s", name);
    setvbuf(stderr, NULL, _IOLBF, 0);
}

void tlog(const char *fmt, ...)
{
    char buf[512];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    uint64_t ms = tether_now_ns() / 1000000ull;
    fprintf(stderr, "[%6llu.%03llu] %s: %s\n", (unsigned long long)(ms / 1000),
            (unsigned long long)(ms % 1000), g_logname, buf);
}

#ifdef __QNXNTO__
/* ==================================================================== */
/* QNX: native message passing                                          */
/* ==================================================================== */
#include <sys/neutrino.h>
#include <sys/dispatch.h>
#include <sys/iomsg.h>

struct tipc_srv {
    name_attach_t *att;
    int self_coid;
    timer_t timer;
};

tipc_srv_t *tipc_server(const char *name)
{
    tipc_srv_t *s = calloc(1, sizeof(*s));
    if (!s) return NULL;
    s->att = name_attach(NULL, name, 0);
    if (!s->att) { tlog("name_attach(%s): %s", name, strerror(errno)); free(s); return NULL; }
    s->self_coid = -1;
    return s;
}

int tipc_recv(tipc_srv_t *s, void *buf, size_t len, tipc_info_t *info)
{
    for (;;) {
        struct _msg_info mi;
        union { struct _pulse pulse; uint16_t type; uint8_t raw[1024]; } *u = buf;
        int rcvid = MsgReceive(s->att->chid, buf, len, &mi);
        if (rcvid == -1) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (rcvid == 0) {
            struct _pulse *p = buf;
            if (p->code == _PULSE_CODE_DISCONNECT) { ConnectDetach(p->scoid); continue; }
            if (p->code == _PULSE_CODE_UNBLOCK) continue;
            if (p->code < _PULSE_CODE_MINAVAIL) continue;
            info->is_pulse = 1;
            info->code = p->code;
            info->value = p->value.sival_int;
            info->rcvid = 0;
            info->pid = -1; info->euid = -1;
            return 0;
        }
        /* name_open() sends an _IO_CONNECT; accept it. */
        if (u->type == _IO_CONNECT) { MsgReply(rcvid, EOK, NULL, 0); continue; }
        if (u->type > _IO_BASE && u->type <= _IO_MAX) { MsgError(rcvid, ENOSYS); continue; }

        info->is_pulse = 0;
        info->rcvid = rcvid;
        info->pid = mi.pid;
        info->euid = -1;
        struct _client_info *ci = NULL;
        if (ConnectClientInfoExt(mi.scoid, &ci, 0) == EOK && ci) {
            info->euid = (int)ci->cred.euid;
            ClientInfoExtFree(&ci);
        }
        return (int)((size_t)mi.msglen < len ? (size_t)mi.msglen : len);
    }
}

int tipc_reply(tipc_srv_t *s, int rcvid, const void *buf, size_t len)
{
    (void)s;
    return MsgReply(rcvid, EOK, buf, len);
}

int tipc_error(tipc_srv_t *s, int rcvid, int err)
{
    (void)s;
    return MsgError(rcvid, err);
}

int tipc_timer(tipc_srv_t *s, uint64_t period_ns, int code, int prio)
{
    struct sigevent ev;
    struct itimerspec its;
    if (s->self_coid == -1) {
        s->self_coid = ConnectAttach(0, 0, s->att->chid, _NTO_SIDE_CHANNEL, 0);
        if (s->self_coid == -1) return -1;
    }
    SIGEV_PULSE_INIT(&ev, s->self_coid, prio, code, 0);
    if (timer_create(CLOCK_MONOTONIC, &ev, &s->timer) == -1) return -1;
    its.it_value.tv_sec = (time_t)(period_ns / 1000000000ull);
    its.it_value.tv_nsec = (long)(period_ns % 1000000000ull);
    its.it_interval = its.it_value;
    return timer_settime(s->timer, 0, &its, NULL);
}

void tipc_server_close(tipc_srv_t *s)
{
    if (!s) return;
    name_detach(s->att, 0);
    free(s);
}

int tipc_connect(const char *name) { return name_open(name, 0); }

int tipc_send(int coid, const void *msg, size_t slen, void *rep, size_t rlen)
{
    return (int)MsgSend(coid, msg, slen, rep, rlen);
}

int tipc_pulse(int coid, int code, int value)
{
    /* -1: deliver at the sender's priority */
    return MsgSendPulse(coid, -1, code, value);
}

void tipc_close(int coid) { name_close(coid); }

#else
/* ==================================================================== */
/* POSIX host emulation with UNIX datagram sockets                      */
/* ==================================================================== */
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/stat.h>
#include <poll.h>

#define TIPC_DIR "/tmp/tether-ipc"
#define TIPC_MAXMSG 4096
#define TIPC_SLOTS 64

enum { K_MSG = 1, K_PULSE = 2, K_REPLY = 3 };
typedef struct { int32_t kind, code, value, status; uint32_t token; } khdr_t;

struct tipc_srv {
    int fd;
    char path[108];
    struct { struct sockaddr_un addr; socklen_t alen; uint32_t token; int used; } slot[TIPC_SLOTS];
    int next;
    pthread_t timer_thr;
    uint64_t period_ns;
    int timer_code;
};

static void name_to_path(const char *name, char *out, size_t len)
{
    char tmp[80];
    snprintf(tmp, sizeof(tmp), "%s", name);
    for (char *p = tmp; *p; p++) if (*p == '/') *p = '_';
    snprintf(out, len, TIPC_DIR "/%s.sock", tmp);
}

tipc_srv_t *tipc_server(const char *name)
{
    mkdir(TIPC_DIR, 0777);
    tipc_srv_t *s = calloc(1, sizeof(*s));
    struct sockaddr_un a = { .sun_family = AF_UNIX };
    name_to_path(name, s->path, sizeof(s->path));
    unlink(s->path);
    snprintf(a.sun_path, sizeof(a.sun_path), "%s", s->path);
    s->fd = socket(AF_UNIX, SOCK_DGRAM, 0);
    if (s->fd < 0 || bind(s->fd, (struct sockaddr *)&a, sizeof(a)) < 0) {
        tlog("bind %s: %s", s->path, strerror(errno));
        free(s);
        return NULL;
    }
    return s;
}

int tipc_recv(tipc_srv_t *s, void *buf, size_t len, tipc_info_t *info)
{
    uint8_t raw[TIPC_MAXMSG + sizeof(khdr_t)];
    for (;;) {
        struct sockaddr_un from;
        socklen_t fl = sizeof(from);
        ssize_t n = recvfrom(s->fd, raw, sizeof(raw), 0, (struct sockaddr *)&from, &fl);
        if (n < 0) { if (errno == EINTR) continue; return -1; }
        if ((size_t)n < sizeof(khdr_t)) continue;
        khdr_t h;
        memcpy(&h, raw, sizeof(h));
        if (h.kind == K_PULSE) {
            info->is_pulse = 1; info->code = h.code; info->value = h.value;
            info->rcvid = 0; info->pid = -1; info->euid = -1;
            return 0;
        }
        if (h.kind != K_MSG) continue;
        int i = s->next;
        s->next = (s->next + 1) % TIPC_SLOTS;
        s->slot[i].addr = from; s->slot[i].alen = fl;
        s->slot[i].token = h.token; s->slot[i].used = 1;
        size_t pl = (size_t)n - sizeof(khdr_t);
        if (pl > len) pl = len;
        memcpy(buf, raw + sizeof(khdr_t), pl);
        info->is_pulse = 0; info->rcvid = i + 1; info->pid = -1; info->euid = -1;
        return (int)pl;
    }
}

static int reply_common(tipc_srv_t *s, int rcvid, int status, const void *buf, size_t len)
{
    int i = rcvid - 1;
    if (i < 0 || i >= TIPC_SLOTS || !s->slot[i].used) { errno = EINVAL; return -1; }
    uint8_t raw[TIPC_MAXMSG + sizeof(khdr_t)];
    khdr_t h = { K_REPLY, 0, 0, status, s->slot[i].token };
    if (len > TIPC_MAXMSG) len = TIPC_MAXMSG;
    memcpy(raw, &h, sizeof(h));
    if (len) memcpy(raw + sizeof(h), buf, len);
    s->slot[i].used = 0;
    return (int)sendto(s->fd, raw, sizeof(h) + len, 0, (struct sockaddr *)&s->slot[i].addr, s->slot[i].alen) < 0 ? -1 : 0;
}

int tipc_reply(tipc_srv_t *s, int rcvid, const void *buf, size_t len)
{ return reply_common(s, rcvid, 0, buf, len); }

int tipc_error(tipc_srv_t *s, int rcvid, int err)
{ return reply_common(s, rcvid, err, NULL, 0); }

static void *timer_main(void *arg)
{
    tipc_srv_t *s = arg;
    int fd = socket(AF_UNIX, SOCK_DGRAM, 0);
    struct sockaddr_un a = { .sun_family = AF_UNIX };
    snprintf(a.sun_path, sizeof(a.sun_path), "%s", s->path);
    struct timespec next;
    clock_gettime(CLOCK_MONOTONIC, &next);
    for (;;) {
        uint64_t ns = (uint64_t)next.tv_nsec + s->period_ns;
        next.tv_sec += (time_t)(ns / 1000000000ull);
        next.tv_nsec = (long)(ns % 1000000000ull);
        clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &next, NULL);
        khdr_t h = { K_PULSE, s->timer_code, 0, 0, 0 };
        sendto(fd, &h, sizeof(h), 0, (struct sockaddr *)&a, sizeof(a));
    }
    return NULL;
}

int tipc_timer(tipc_srv_t *s, uint64_t period_ns, int code, int prio)
{
    (void)prio;
    s->period_ns = period_ns;
    s->timer_code = code;
    return pthread_create(&s->timer_thr, NULL, timer_main, s);
}

void tipc_server_close(tipc_srv_t *s)
{
    if (!s) return;
    close(s->fd);
    unlink(s->path);
    free(s);
}

/* client side */
#define TIPC_MAXCO 32
static struct { int fd; char path[108]; uint32_t token; } g_co[TIPC_MAXCO];
static int g_co_init;
static pthread_mutex_t g_co_mx = PTHREAD_MUTEX_INITIALIZER;

int tipc_connect(const char *name)
{
    static int counter;
    char target[108];
    name_to_path(name, target, sizeof(target));
    if (access(target, F_OK) != 0) { errno = ENOENT; return -1; }
    pthread_mutex_lock(&g_co_mx);
    if (!g_co_init) { for (int i = 0; i < TIPC_MAXCO; i++) g_co[i].fd = -1; g_co_init = 1; }
    int i;
    for (i = 0; i < TIPC_MAXCO && g_co[i].fd != -1; i++) ;
    if (i == TIPC_MAXCO) { pthread_mutex_unlock(&g_co_mx); errno = EMFILE; return -1; }
    int fd = socket(AF_UNIX, SOCK_DGRAM, 0);
    struct sockaddr_un me = { .sun_family = AF_UNIX }, to = { .sun_family = AF_UNIX };
    snprintf(g_co[i].path, sizeof(g_co[i].path), TIPC_DIR "/c-%d-%d.sock", (int)getpid(), counter++);
    unlink(g_co[i].path);
    snprintf(me.sun_path, sizeof(me.sun_path), "%s", g_co[i].path);
    snprintf(to.sun_path, sizeof(to.sun_path), "%s", target);
    if (bind(fd, (struct sockaddr *)&me, sizeof(me)) < 0 ||
        connect(fd, (struct sockaddr *)&to, sizeof(to)) < 0) {
        close(fd); unlink(g_co[i].path);
        pthread_mutex_unlock(&g_co_mx);
        return -1;
    }
    g_co[i].fd = fd;
    pthread_mutex_unlock(&g_co_mx);
    return i;
}

int tipc_send(int coid, const void *msg, size_t slen, void *rep, size_t rlen)
{
    if (coid < 0 || coid >= TIPC_MAXCO || g_co[coid].fd < 0) { errno = EBADF; return -1; }
    uint8_t raw[TIPC_MAXMSG + sizeof(khdr_t)];
    khdr_t h = { K_MSG, 0, 0, 0, ++g_co[coid].token };
    if (slen > TIPC_MAXMSG) slen = TIPC_MAXMSG;
    memcpy(raw, &h, sizeof(h));
    memcpy(raw + sizeof(h), msg, slen);
    if (send(g_co[coid].fd, raw, sizeof(h) + slen, 0) < 0) return -1;
    for (;;) {
        struct pollfd pf = { g_co[coid].fd, POLLIN, 0 };
        int pr = poll(&pf, 1, 1000);
        if (pr == 0) { errno = ETIMEDOUT; return -1; }
        if (pr < 0) { if (errno == EINTR) continue; return -1; }
        ssize_t n = recv(g_co[coid].fd, raw, sizeof(raw), 0);
        if (n < (ssize_t)sizeof(khdr_t)) return -1;
        khdr_t r;
        memcpy(&r, raw, sizeof(r));
        if (r.token != h.token) continue;           /* stale reply */
        if (r.status) { errno = r.status; return -1; }
        size_t pl = (size_t)n - sizeof(khdr_t);
        if (pl > rlen) pl = rlen;
        if (pl) memcpy(rep, raw + sizeof(khdr_t), pl);
        return 0;
    }
}

int tipc_pulse(int coid, int code, int value)
{
    if (coid < 0 || coid >= TIPC_MAXCO || g_co[coid].fd < 0) { errno = EBADF; return -1; }
    khdr_t h = { K_PULSE, code, value, 0, 0 };
    return send(g_co[coid].fd, &h, sizeof(h), MSG_DONTWAIT) < 0 ? -1 : 0;
}

void tipc_close(int coid)
{
    if (coid < 0 || coid >= TIPC_MAXCO || g_co[coid].fd < 0) return;
    close(g_co[coid].fd);
    unlink(g_co[coid].path);
    g_co[coid].fd = -1;
}
#endif
