---
id: tether-latency-envelope
title: A latency-aware safety envelope with message passing and SLM on QNX 8.0
summary: Build and run a hard real-time controller that limits a remote-driven car's speed by measured latency, with a watchdog and minimal risk maneuver, a resource manager, and SLM restart, on QNX OS 8.0 in QEMU.
categories: Safety & Real-Time, Automotive
tags: intermediate
platforms: QEMU
published: 2026-12-09
featured: false
status: draft
authors: TETHER team
feedback_link: https://github.com/qnx/codelabs/issues

# A latency-aware safety envelope with message passing and SLM on QNX 8.0

## Overview
Duration: 5:00

Since December 2025, remote driving has been legal on German public roads. The remote driver sees the road late and their commands arrive late. At 50 km/h, 300 ms of total delay is 4.2 m driven blind. **TETHER** is a vehicle-side safety unit that runs on QNX OS 8.0 and decides, every 10 ms, how fast the remote driver may go given the delay **measured right now**.

In this codelab you will read, build, run and break the real TETHER code. You will learn the QNX building blocks by seeing each one do a real job:

| You will build / study | QNX feature |
|---|---|
| A 100 Hz controller that clamps operator commands to a speed envelope | `name_attach`, `MsgReceive`, `MsgReply`, `MsgSend`, timer pulses |
| A watchdog and minimal risk maneuver (MRM) executor that stops the car if the controller dies | `MsgSendPulse` heartbeats, `SCHED_FIFO`, CPU runmasks |
| A resource manager at `/dev/tether/latency` | `resmgr_attach`, `io_write`, `io_read`, `io_devctl` |
| Background network processes that cannot starve the safety loop | `SCHED_SPORADIC` |
| Automatic restart of any crashed process | SLM (System Launch and Monitor) |
| Only the safety processes may drive the actuators | `ConnectClientInfoExt`, privilege drop |

The system is seven processes. The two that matter most are `tether-envelope` (priority 50, CPU 1) and `tether-mrm` (priority 55, CPU 1).

![Mission view: map, stopping-distance cone, v / v_max / cap, latency chart, event log](images/mission-view.png)

<!-- SCREENSHOT PLACEHOLDER: capture mission.html while driving; save as docs/codelab/images/mission-view.png -->

![Latency chart rising while the v_max line falls](images/latency-vs-vmax.png)

<!-- SCREENSHOT PLACEHOLDER: mission view during the impairment panel's "Wi-Fi degrading" scenario -->

### What you'll need

- About 60 to 90 minutes
- A Linux host with KVM, or Windows 11 with WSL2 (Ubuntu 24.04) and `/dev/kvm` available in WSL
- QNX Software Development Platform 8.0 (the free QNX Everywhere licence) installed at `~/qnx800`
- `qemu-system-x86_64`, `make`, `gcc`, `python3`, `ssh`, and Node 18+ if you want the web mission view
- Basic C. No prior QNX experience is assumed

### What you'll learn

- How synchronous message passing gives you priority inheritance for free
- How to write a small resource manager and test it with `echo` and `cat`
- How to combine priorities, runmasks and sporadic budgets, and how to observe them with `pidin`
- How to make a watchdog that does not false-trip when a VM stalls
- How SLM restarts failed processes and why its dependencies are stateless

> aside negative
> **Honest limits.** QNX OS 8.0 has no adaptive partitioning (APS) and TETHER does not use it; isolation here comes from separate processes, strict priorities, runmasks and sporadic budgets. The vehicle is simulated. QEMU on a laptop is not a real-time platform. Every latency number in this codelab is the network's and the video pipeline's, measured by TETHER's own software. They are **not** QNX benchmarks and say nothing about QNX performance or about any other operating system.

## Set up SDP 8.0 and a QEMU image
Duration: 10:00

Get the code and load the SDP environment (this sets `QNX_TARGET`, puts `qcc` and `mkqnximage` on your `PATH`):

```bash
git clone <your TETHER repository URL> TETHER
cd TETHER/qnx
source ~/qnx800/qnxsdp-env.sh
```

Optionally run the host unit tests first. They use a POSIX emulation of message passing, so they work without QNX:

```bash
make test        # 122 checks: envelope physics, clamping, geofence, MRM, regulation, audit attacks, keyed chain
```

Cross-compile for QNX with `qcc`. The `Makefile` selects the QNX toolchain with one variable:

```makefile
ifeq ($(TARGET),qnx)
  CC      := qcc -Vgcc_ntox86_64
  OUT     := build/qnx-x86_64
  LDLIBS  := -lm -lsocket
```

```bash
make qnx         # produces build/qnx-x86_64/tether-*
```

Now build the bootable image. `target/build-image.sh` runs `make qnx`, stages the binaries, writes three `mkqnximage` snippets and then calls `mkqnximage`:

```bash
./target/build-image.sh        # default VM directory: ~/tether-vm
```

The interesting part of the script is the `mkqnximage` call and the snippets:

```bash
mkqnximage --noprompt --force --type=qemu --arch=x86_64 --cpu=4 --ram=1G \
           --hostname=tether --ip=dhcp --data-size=64 --ssh-ident="$SSH_PUB" --build
```

- `data_files.custom` copies the binaries and `slm-tether.xml` into `/data/tether` on the target and creates `/data/tether/log` owned by uid 1103.
- `post_start.custom` runs `/data/tether/start.sh`, which starts SLM with TETHER's configuration.
- `profile.custom` adds `/data/tether/bin` to `PATH`.

Boot it. `run-qemu.sh` uses QEMU **user-mode networking**, so it needs no root and no bridge. The guest reaches your host at `10.0.2.2`, and the host reaches the guest's `sshd` through a forwarded port, 2240 by default:

```bash
HEADLESS=1 ./target/run-qemu.sh      # background; console log in ~/tether-vm/console.log
# the networking line inside the script:
#   -netdev user,id=net0,hostfwd=tcp:127.0.0.1:${SSH_PORT:-2240}-:22
ssh -p 2240 root@localhost
```

On the target, check that SLM started everything:

```bash
pidin -p tether
ls /dev/tether /dev/name/local/tether
```

You should see `latency` in `/dev/tether`, and the names `envelope`, `mrm`, `vehicle` and `recorder` under `/dev/name/local/tether`. The helper `./target/qnx-status.sh` (run through `./target/qnx-run.sh target/qnx-status.sh`) prints processes, priorities and logs in one go.

> aside positive
> If you do not have `/dev/kvm`, `run-qemu.sh` falls back to `-cpu max` (software emulation). It still boots but timing is much worse, so expect the MRM watchdog and latency numbers to look degraded.

## Message passing basics
Duration: 10:00

In QNX, almost everything is a **synchronous message**: a client calls `MsgSend()` and blocks; a server calls `MsgReceive()`, works, and calls `MsgReply()`, which unblocks the client. Servers publish a name with `name_attach()`, which appears under `/dev/name/local/`; clients find it with `name_open()`.

TETHER wraps this in a tiny API (`tipc.h`) so the same code can also be unit-tested on a Linux host. The QNX half of `qnx/src/common/tipc.c` is the part you care about.

The server side:

```c
tipc_srv_t *tipc_server(const char *name)
{
    tipc_srv_t *s = calloc(1, sizeof(*s));
    if (!s) return NULL;
    s->att = name_attach(NULL, name, 0);
    if (!s->att) { tlog("name_attach(%s): %s", name, strerror(errno)); free(s); return NULL; }
    s->self_coid = -1;
    return s;
}
```

The receive loop, with the three things every new QNX programmer trips over:

```c
int rcvid = MsgReceive(s->att->chid, buf, len, &mi);
if (rcvid == -1) {
    if (errno == EINTR) continue;
    return -1;
}
if (rcvid == 0) {                       /* a pulse, not a message */
    struct _pulse *p = buf;
    if (p->code == _PULSE_CODE_DISCONNECT) { ConnectDetach(p->scoid); continue; }
    if (p->code == _PULSE_CODE_UNBLOCK) continue;
    if (p->code < _PULSE_CODE_MINAVAIL) continue;
    ...
}
/* name_open() sends an _IO_CONNECT; accept it. */
if (u->type == _IO_CONNECT) { MsgReply(rcvid, EOK, NULL, 0); continue; }
if (u->type > _IO_BASE && u->type <= _IO_MAX) { MsgError(rcvid, ENOSYS); continue; }
```

1. `MsgReceive()` returns **0** for a pulse and a positive `rcvid` for a message you must reply to. Check which you got.
2. System pulses (`_PULSE_CODE_DISCONNECT`, `_PULSE_CODE_UNBLOCK`) arrive on your channel. Detach on disconnect, and ignore codes below `_PULSE_CODE_MINAVAIL`.
3. **The `_IO_CONNECT` gotcha.** `name_open()` does not just look up a name. It sends a real connect message to your channel, and the client blocks in `name_open()` until you reply. If your server treats every message as application data and never replies to `_IO_CONNECT`, clients hang or fail to connect. Reply `EOK` to it, and reject the other `_IO_*` messages with `MsgError(rcvid, ENOSYS)` so a stray `open()` cannot be mistaken for your protocol.

The client side is very small:

```c
int tipc_connect(const char *name) { return name_open(name, 0); }

int tipc_send(int coid, const void *msg, size_t slen, void *rep, size_t rlen)
{
    return (int)MsgSend(coid, msg, slen, rep, rlen);
}
```

And the server replies with `MsgReply(rcvid, EOK, buf, len)` (or `MsgError(rcvid, err)`, which makes the client's `MsgSend` return `-1` with `errno = err`). You will use that `MsgError` path in step 10.

### Try it

Look at who talks to whom on the target:

```bash
ls /dev/name/local/tether
pidin -p tether-envelope -f aNtSl     # STATE column: RECEIVE = waiting for a message
```

A healthy TETHER spends most of its life in `RECEIVE` or `SIGWAITINFO`: servers waiting for work.

> aside positive
> Further reading: the QNX System Architecture guide chapter on interprocess communication, https://www.qnx.com/developers/docs/8.0/com.qnx.doc.neutrino.sys_arch/topic/ipc.html

## Timer pulses for a 100 Hz loop
Duration: 5:00

A **pulse** is a tiny non-blocking message (a code and a value) that cannot be replied to. It is the right tool for ticks and heartbeats. TETHER's controllers have no sleep loop. They block in `MsgReceive()` and a kernel timer sends them a pulse every 10 ms, so ticks and incoming messages go through the same single receive loop.

From `tipc_timer()` in `tipc.c`:

```c
s->self_coid = ConnectAttach(0, 0, s->att->chid, _NTO_SIDE_CHANNEL, 0);
SIGEV_PULSE_INIT(&ev, s->self_coid, prio, code, 0);
timer_create(CLOCK_MONOTONIC, &ev, &s->timer);
its.it_value.tv_sec = (time_t)(period_ns / 1000000000ull);
its.it_value.tv_nsec = (long)(period_ns % 1000000000ull);
its.it_interval = its.it_value;
timer_settime(s->timer, 0, &its, NULL);
```

The process attaches a connection to **its own channel** (`ConnectAttach` with `_NTO_SIDE_CHANNEL`), then asks the kernel to deliver a pulse on that connection every `period_ns` (10 000 000 ns, so 100 Hz). The `prio` argument is the priority the pulse is delivered at.

The envelope's main loop dispatches on the pulse code:

```c
if (tipc_timer(srv, 10000000ull, TPULSE_TICK, prio) != 0) { ... }
...
for (;;) {
    int n = tipc_recv(srv, &m, sizeof(m), &info);
    if (info.is_pulse) {
        if (info.code == TPULSE_TICK) {
            uint64_t now = tether_now_ns();
            if (last_tick && now - last_tick > 15000000ull) S.overruns++;
            last_tick = now;
            S.tick++;
            tick();
        }
        continue;
    }
    switch (m.hdr.type) { case TMSG_OPCMD: ... }
}
```

Note the overrun counter: if two ticks are more than 15 ms apart, the envelope records it. Real-time code should measure its own jitter.

## SCHED_FIFO, runmasks and SCHED_SPORADIC
Duration: 12:00

`qnx/src/common/rt.c` holds the helpers every process calls.

**Fixed priorities.** QNX threads at the same priority under `SCHED_FIFO` run until they block. A higher-priority ready thread always preempts a lower one:

```c
int rt_fifo(int prio)
{
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = prio;
    int rc = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
    ...
}
```

TETHER's order is MRM 55 > envelope 50 > vehicle 40 > network and logging. The MRM executor sits above the envelope so that when it must stop the car, nothing the envelope does can delay it.

**Runmasks.** Pin the two safety processes to CPU 1 and leave CPU 0 for the network-facing processes:

```c
#ifdef __QNXNTO__
    if (ThreadCtl(_NTO_TCTL_RUNMASK, (void *)(uintptr_t)mask) == -1) return -1;
#endif
```

The envelope and MRM are started with `-m 0x2` (bit 1 = CPU 1). The helper first clamps the mask to the CPUs that exist, so the same binary still runs on a one-CPU board.

**Sporadic scheduling.** `tether-link` and `tether-video` read UDP packets from the network. A packet flood or a bug must not starve the envelope. `SCHED_SPORADIC` gives a thread a *budget* at a high priority per replenishment period; when the budget is spent the thread drops to a low priority until it is replenished:

```c
sp.sched_priority = prio;
sp.sched_ss_low_priority = low_prio;
sp.sched_ss_max_repl = max_repl;
sp.sched_ss_repl_period.tv_nsec = (long)(period_us % 1000000u) * 1000;
sp.sched_ss_init_budget.tv_nsec = (long)(budget_us % 1000000u) * 1000;
pthread_setschedparam(pthread_self(), SCHED_SPORADIC, &sp);
```

TETHER uses 3 ms per 10 ms for `tether-link` (priority 32, then 9) and 2 ms per 10 ms for `tether-video` (priority 35, then 8).

> aside negative
> QNX OS 8.0 does not include adaptive partitioning, so CPU percentage guarantees between groups of processes are not available. Sporadic budgets per thread, strict priorities and runmasks are the tools used here.

### Observe it with pidin

```bash
pidin -p tether -f aNhpJl      # as used in this codelab; adjust the format letters to taste
```

Here is the recorded output while driving (priority with policy letter `f` = FIFO or `s` = sporadic, state, CPU):

```
     pid name               thread name          prio STATE          cpu
  348182 tether-latency     1                     50f RECEIVE          1
  348184 tether-vehicle     1                     50f RECEIVE          1
  352283 tether-video       1                     35s SIGWAITINFO      0
  376834 tether-mrm         1                     50f RECEIVE          1
  376850 tether-envelope    1                     50f RECEIVE          1
  376855 tether-link        1                     32s SIGWAITINFO      0
```

Look carefully, because this shows priority inheritance on a real system:

- `tether-latency` is started with `rt_fifo(15)`, and `tether-vehicle` with `rt_fifo(40)`. Yet both show **50f**.
- They are servers. While one handles a message from `tether-envelope` (priority 50), QNX raises the server thread to the **sender's priority**. A low-priority resource manager therefore cannot hold up the envelope because something at priority 30 preempts it: while serving the envelope, it *is* a priority-50 thread.
- When `tether-video` (35) writes a sample, the same resource manager runs at 35 for that message.
- `tether-video` and `tether-link` show `s`, sporadic.
- `tether-mrm` also shows 50f in this capture although its base priority is 55 (its heartbeat pulses arrive at the envelope's priority). Do not assume a lower number means a bug: the displayed priority is the thread's current, possibly inherited, priority.

You get this with no mutexes to tune and no protocol: it is a property of synchronous `MsgSend`/`MsgReceive`.

### Watch a sporadic budget run out

The video process has a test hook: `kill -USR1` makes it spin. Find its pid and watch its priority fall from 35 to 8 after its 2 ms budget, while the envelope keeps ticking:

```bash
slay -s USR1 tether-video
pidin -p tether-video -f aNhpJl
```

> aside positive
> Further reading: the Resource Managers and Scheduling chapters at https://www.qnx.com/developers/docs/8.0/. Look for `SCHED_SPORADIC` in the Library Reference.

## Write a resource manager
Duration: 12:00

A **resource manager** is a process that registers a path name in the filesystem namespace and handles the POSIX calls (`open`, `read`, `write`, `devctl`) that arrive for it as messages. `tether-latency` exposes the measured video and command delay at `/dev/tether/latency`.

The interface is deliberately tiny and testable from a shell:

```
echo "g2g 182.5" > /dev/tether/latency     # video glass-to-glass sample (ms)
echo "up 41.0"   > /dev/tether/latency     # command uplink sample (ms)
cat /dev/tether/latency                    # human-readable summary
devctl(fd, DCMD_TETHER_LAT_GET, ...)       # binary struct for the envelope
```

### Setup

Everything starts in `main()`:

```c
iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &g_cfuncs, _RESMGR_IO_NFUNCS, &g_iofuncs);
g_iofuncs.write = io_write;
g_iofuncs.read = io_read;
g_iofuncs.devctl = io_devctl;
iofunc_attr_init(&g_attr, S_IFCHR | 0666, NULL, NULL);
...
resmgr_attach(dpp, &rattr, TETHER_LATENCY_PATH, _FTYPE_ANY, 0,
              &g_cfuncs, &g_iofuncs, &g_attr);
```

`iofunc_func_init()` fills the connect and I/O function tables with default handlers, then you override only what you need. The attribute `S_IFCHR | 0666` makes it a character device that any process may open. Authorisation for *actuation* is separate and happens in the vehicle (step 10).

The loop is the standard one:

```c
dispatch_context_t *ctp = dispatch_context_alloc(dpp);
for (;;) {
    if ((ctp = dispatch_block(ctp)) == NULL) { ... return 1; }
    dispatch_handler(ctp);
}
```

### io_write

```c
static int io_write(resmgr_context_t *ctp, io_write_t *msg, RESMGR_OCB_T *ocb)
{
    int st = iofunc_write_verify(ctp, msg, ocb, NULL);
    if (st != EOK) return st;
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) return ENOSYS;
    size_t nbytes = _IO_WRITE_GET_NBYTES(msg);
    char buf[256];
    size_t n = nbytes < sizeof(buf) ? nbytes : sizeof(buf);
    if (resmgr_msgget(ctp, buf, n, sizeof(msg->i)) == -1) return errno;
    ingest_text(buf, n);
    _IO_SET_WRITE_NBYTES(ctp, nbytes);
    ...
    return EOK;
}
```

Always verify first (`iofunc_write_verify` checks the file was opened for writing), refuse extended types you do not implement, then pull the payload out of the client's message with `resmgr_msgget()`. The data starts after the `io_write_t` header, hence the offset `sizeof(msg->i)`. Finally report how many bytes you consumed.

### io_read

`io_read` formats a summary and uses the OCB's offset so `cat` terminates at end of file: when `off >= len` it returns zero bytes. The rest replies with `MsgReplyv()` and returns `_RESMGR_NOREPLY` because the reply has already been sent.

### io_devctl

The envelope does not parse text. It uses `devctl()` to get a binary struct:

```c
int st = iofunc_devctl_default(ctp, msg, ocb);
if (st != _RESMGR_DEFAULT) return st;
switch (msg->i.dcmd) {
case DCMD_TETHER_LAT_GET: {
    tether_latency_t *o = _DEVCTL_DATA(msg->o);
    compute(o);
    memset(&msg->o, 0, sizeof(msg->o));
    msg->o.ret_val = 0;
    msg->o.nbytes = sizeof(*o);
    return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(*o));
}
```

Let `iofunc_devctl_default()` handle the standard commands first; only if it returns `_RESMGR_DEFAULT` is the command yours.

### Test it

On the target:

```bash
cat /dev/tether/latency
echo "g2g 180" > /dev/tether/latency
echo "up 40"   > /dev/tether/latency
cat /dev/tether/latency
```

The summary prints `valid`, a window p95 for each path and the sample ages. Note `valid=1` appears only when **both** the video and the uplink path have a fresh sample (newer than the stale limit). Feed one path and wait, and `valid` returns to 0. That is intentional: unknown latency is not good latency. Reset the windows with `echo reset > /dev/tether/latency`.

> aside positive
> If the live `tether-link` and `tether-video` processes are also writing, your manual samples are mixed with theirs. For a clean experiment, stop the station or use `echo reset`.

> aside positive
> Further reading: https://www.qnx.com/developers/docs/8.0/com.qnx.doc.neutrino.sys_arch/topic/resource.html and the Writing a Resource Manager guide in the QNX 8.0 documentation.

## The envelope math and command clamping
Duration: 8:00

The operator reacts to what they saw `t_lat` ago, and the car reacts to their command `t_lat` later. So the car may only go as fast as lets it stop within the free space the operator can see, after driving blind for `t_lat`:

```
v · t_lat  +  v² / (2 · a_brake)  ≤  d_free
```

Solve the quadratic for `v` and you have the code in `tether_core.c`:

```c
double tether_vmax_for(double d_free, double t, double a)
{
    if (d_free <= 0.0 || a <= 0.0) return 0.0;
    if (t < 0.0) t = 0.0;
    return a * (-t + sqrt(t * t + 2.0 * d_free / a));
}
```

Work one example with `a_brake = 4.5 m/s²`. With 37 m of free space and a total delay of 231 ms: `4.5 · (√(0.231² + 2·37/4.5) − 0.231)` = 17.2 m/s, or 62 km/h. With 490 ms it is 58 km/h. With only 15 m free (a parked van) the same delays give 38 and 35 km/h. Latency costs most when free space is short, which is exactly when it is dangerous. The result is also capped at the 80 km/h regulatory limit.

`t_lat` is not one number. The envelope uses the p95 glass-to-glass plus the p95 uplink delay (read from `/dev/tether/latency` through `devctl`), plus a 40 ms camera constant and a 50 ms actuation constant:

```c
static double lat_total_ms(void)
{
    return S.lat.total_ms + P.t_camera_ms + P.t_actuation_ms;
}
```

### Clamping

`tether_envelope_clamp()` turns an operator command into an actuator command:

- Below `v_max`, acceleration is limited by a proportional term so the car settles at `v_max`.
- Above `v_max`, the envelope brakes on its own, with at least the deceleration needed to stop in the free space. It acts on board, so its reaction time is the local actuation delay, not the operator's network latency.
- **Braking always passes through.** Operator braking is never reduced.
- Steering is limited with speed so lateral acceleration stays below about 4 m/s².

### Try it

With the station running (or by feeding the resource manager by hand), watch `v_max` fall as you raise the latency:

```bash
echo "g2g 100" > /dev/tether/latency; echo "up 40" > /dev/tether/latency
echo "g2g 450" > /dev/tether/latency; echo "up 40" > /dev/tether/latency
```

In the mission view, the `v_max` line follows the latency chart. Above 600 ms total delay (for 100 ms), the envelope stops clamping and asks for a minimal risk maneuver instead.

## Heartbeat pulses and a watchdog that counts its own ticks
Duration: 8:00

What if the envelope itself crashes or hangs? Nothing would clamp the operator. That is why a separate process, `tether-mrm`, watches the envelope. It has no network code and is a higher priority (55), so nothing the network does can delay it.

Every tick, the envelope sends the MRM a **pulse** carrying its mode and any MRM request. A pulse never blocks, so a dead MRM cannot stall the envelope:

```c
if (reconnect(&g_mrm, TETHER_SVC_MRM)) {
    if (tipc_pulse(g_mrm, TPULSE_ENV_HB, TETHER_HB_VALUE(S.mode, S.mrm_reason, S.armed)) != 0) {
        tipc_close(g_mrm); g_mrm = -1;
    }
}
```

`tipc_pulse()` is `MsgSendPulse(coid, -1, code, value)`. The `-1` means "deliver at the sender's own priority".

On the MRM side the naive watchdog is "has the heartbeat been missing for more than 50 ms?" On a VM that is wrong. The whole guest can be descheduled by the hypervisor for tens of milliseconds, and both processes stall *together*, so when they wake up the last heartbeat looks old even though nothing failed. TETHER's watchdog therefore requires **two** conditions:

```c
/* Both conditions must hold: the heartbeat is older than the timeout AND this
 * executor has itself run that many 10 ms ticks without one. The tick count makes
 * the watchdog immune to the whole virtual CPU being descheduled. */
if (ever_hb) missed++;
double hb_age = ever_hb ? (now - last_hb) / 1e6 : 0;
int timeout_ticks = (int)((P.env_hb_timeout_ms + 9.999) / 10.0);
bool hb_lost = ever_hb && hb_age > P.env_hb_timeout_ms && missed > timeout_ticks;
```

Wall-clock age alone jumps after a stall. A count of the watchdog's *own* 10 ms ticks since the last heartbeat only advances when the watchdog actually gets to run and handle a tick. The heartbeat handler resets `missed = 0`. Right after a whole-VM stall the heartbeat looks old, but the tick count is still small, so the car is not stopped for no reason. A genuinely dead envelope lets both conditions become true.

The timeout is a parameter. The compiled-in default is 50 ms for real hardware. The SLM configuration passes `-t 150` (see step 9) because the QEMU profile runs under nested virtualisation on a laptop.

When the heartbeat is lost, the MRM executor commands a deterministic stop. `tether_mrm_command()` sets a constant 3.5 m/s² deceleration, steering held on the arc the car is on and hazard lights on, and the executor writes it to the vehicle every tick. It releases only when an operator re-arms through the envelope while the car is at standstill.

> aside negative
> The watchdog is deliberately conservative about *false trips*, but it will still stop the car if the VM stalls long enough that real time has passed and its own ticks also accumulate. TETHER fails safe: a degraded link or a stalled VM stops the car.

## SLM: restart on failure
Duration: 8:00

SLM (System Launch and Monitor) starts processes in dependency order and watches them. Tether's configuration is `qnx/target/slm-tether.xml`. Each component looks like this:

```xml
<SLM:component name="tether-envelope">
    <SLM:depend state="stateless">tether-mrm</SLM:depend>
    <SLM:depend state="stateless">tether-latency</SLM:depend>
    <SLM:command>/data/tether/bin/tether-envelope</SLM:command>
    <SLM:args>-U 1101 -p 50 -m 0x2</SLM:args>
    <SLM:stdout>/data/tether/log/envelope.out</SLM:stdout>
    <SLM:stderr>/data/tether/log/envelope.out</SLM:stderr>
    <SLM:waitfor wait="pathname">/dev/name/local/tether/envelope</SLM:waitfor>
    <SLM:repair>restart</SLM:repair>
</SLM:component>
```

- `<SLM:waitfor wait="pathname">` tells SLM the component is ready only when its name appears. That is why `name_attach()` and `resmgr_attach()` should happen early in `main()`.
- `<SLM:depend state="stateless">` means "start me after that one has started". The word **stateless** is the design: a dependency only *orders start-up*. If `tether-mrm` is restarted, SLM does **not** restart `tether-envelope` as well. Every client reconnects by itself, which you saw in `reconnect()` in the envelope: on any `tipc_send` failure it closes the connection and tries `name_open` again on the next tick. A restart of one process stays local.
- `<SLM:repair>restart</SLM:repair>` restarts the process if it dies.
- The comment block at the top of the file also records the uids: 1101 is the safety identity, 1102 the network, 1103 the services.

### Try it

```bash
./target/qnx-ssh.sh slay -9 tether-video
./target/qnx-ssh.sh pidin -p tether-video      # new pid, restarted by SLM
```

Now the interesting one, killing the controller itself while the car is moving (use the web operator page or `node tools/autodrive.js` to get it moving):

```bash
./target/qnx-ssh.sh slay -9 tether-envelope
```

Watch the event log. The MRM executor sees the heartbeat stop and starts a controlled stop on its own. SLM restarts the envelope in milliseconds, and the fresh envelope, which starts `DISARMED` but sees the car still moving, hands over to the deterministic MRM instead of letting go:

```c
case MODE_DISARMED:
    /* Fresh start (e.g. SLM restarted us after a crash) with the car still
     * moving: nobody is in control, hand over to the deterministic MRM. */
    if (S.veh.v > 0.1) { enter_mrm(MRM_ENVELOPE_RESTART); break; }
```

Recorded on the QNX target:

```
                      (slay -9 tether-envelope at 42.8 km/h; SLM restarts it in milliseconds)
ENVELOPE_START        envelope controller online (SCHED_FIFO 50, runmask 0x2)
MRM_START             envelope restarted while moving | controlled stop at 3.5 m/s^2 from 42.8 km/h, hazards on
MRM_COMPLETE          envelope restarted while moving | stopped in 21.1 m and 3.4 s from 42.8 km/h, holding brake
```

Defence in depth: envelope, then MRM executor, then the vehicle's own failsafe. Each layer works when the one above it is gone.

## Authorising callers and dropping privileges
Duration: 7:00

Anything on the box could try to send the vehicle an `ACTUATE` message. The vehicle checks **who** is sending. In `tipc_recv()` the QNX implementation asks the kernel for the sender's credentials:

```c
struct _client_info *ci = NULL;
if (ConnectClientInfoExt(mi.scoid, &ci, 0) == EOK && ci) {
    info->euid = (int)ci->cred.euid;
    ClientInfoExtFree(&ci);
}
```

`mi.scoid` comes from the `_msg_info` that `MsgReceive` filled in. The uid is supplied by the kernel and cannot be forged by the client. The vehicle then enforces:

```c
case TMSG_ACTUATE:
    if (strict && info.euid != -1 && info.euid != TETHER_UID_CTL) {
        if ((rejected++ % 100) == 0)
            tlog("REJECTED actuator command from pid %d uid %d (not a safety process)", info.pid, info.euid);
        tipc_error(srv, info.rcvid, EPERM);
        break;
    }
```

The envelope and the MRM run as uid 1101 (`TETHER_UID_CTL`). Anything else gets `EPERM` back from `MsgSend`, via `MsgError`.

**Dropping privileges.** Creating names, setting priorities, runmasks and `mlockall()` need root. Running the control loop as root does not. Every process does its privileged setup first and then drops:

```c
rt_fifo(prio);
if (rt_runmask(mask) != 0) ...
rt_lock_memory();
tipc_srv_t *srv = tipc_server(TETHER_SVC_ENVELOPE);
...
if (rt_drop_privileges(uid) != 0) tlog("drop privileges to %d failed", uid);
```

```c
int rt_drop_privileges(int uid)
{
    if (uid <= 0) return 0;
    if (getuid() != 0) return 0;
    if (setgid((gid_t)uid) != 0) return -1;
    if (setuid((uid_t)uid) != 0) return -1;
    return 0;
}
```

The gid is dropped first; after `setuid` you could no longer change it. The uid comes from the `-U` argument in the SLM file.

### Try it

```bash
./target/qnx-ssh.sh /data/tether/bin/tether-ctl -U 1102 actuate 3
```

Expected output:

```
uid 1102 writing accel 3.0 m/s^2 directly to the vehicle ... REFUSED: Operation not permitted
```

The vehicle log shows the `REJECTED actuator command` line with the offending pid and uid.

> aside negative
> This is an application-level check based on kernel-supplied credentials. TETHER adds a second, kernel-enforced layer with a compiled QNX security policy (see below).

### A security policy: let the kernel say no

Every TETHER process runs under its own security type. In secpol images SLM assigns the type with `<SLM:type>tether_envelope_t</SLM:type>`. A channel takes the type of the process that created it. Once a policy is loaded, nothing may connect to a channel unless a rule allows it.

1. Build an image with `SECPOL=open ./target/build-image.sh` and exercise the system. `secpolgenerate` writes every rule the system needed to `/dev/secpolgenerate/policy`; `qnx/tests/secpol_generate.sh` automates this.
2. Review the result. TETHER's reviewed policy, `qnx/target/secpol/tether.pol`, allows the vehicle channel to only two types:

```
allow tether_envelope_t self:ability { nonroot channel_connect:tether_recorder_t,tether_latency_t,tether_vehicle_t,tether_mrm_t };
allow tether_mrm_t      self:ability { nonroot channel_connect:tether_recorder_t,tether_vehicle_t };
```

3. Build with `SECPOL=secure` (`qnx/tests/secpol_verify.sh`). A root shell now gets:

```
# tether-ctl actuate 3.0
uid 0: connecting to the vehicle channel REFUSED by the security policy: Operation not permitted
```

## Keep the real-time loop off the disk
Duration: 5:00

The recorder writes TETHER's hash-chained event log and calls `fdatasync()` to make it durable. If the envelope's 100 Hz loop reported events by calling the recorder with `MsgSend()`, it would block for as long as the disk takes. Priority inheritance would raise the recorder to priority 50 while it serves the envelope, but it cannot make the disk faster.

The rule: **a hard real-time loop must never wait on something whose latency you do not control**, including a log writer, a file, a socket or a lower-priority server. TETHER fixes it with a non-blocking ring buffer in `src/common/evq.c`:

```c
void evq_post(const char *type, const char *fmt, ...)
{
    ...
    /* No logging here: stderr may be a file on disk and this runs in the
     * hard real-time loop. The worker thread logs. */

    pthread_mutex_lock(&g_mx);
    int next = (g_head + 1) % EVQ_N;
    if (next == g_tail) g_dropped++;
    else { ev.lseq = ++g_lseq; g_q[g_head] = ev; g_head = next; pthread_cond_signal(&g_cv); }
    pthread_mutex_unlock(&g_mx);
}
```

The loop only copies a small struct into a 64-slot ring and signals. If the ring is full it **drops and counts** the event rather than blocking. A worker thread at the low priority 17 or 18 (`evq_start(18)` in the envelope, 17 in the MRM) does the slow part: it logs, connects to the recorder and does the `tipc_send`.

Check the design against a few questions:

- The mutex is only ever held for a few instructions, by the loop and by the worker. Why is that acceptable here but a `fdatasync()` under it would not be?
- What happens to an event if the recorder is down? (The worker keeps retrying the same event, the ring fills, new events are dropped and counted, and the control loop never notices.)
- Why does the loop count dropped events instead of waiting for space in the ring?

> aside positive
> The same reasoning is why the envelope and the MRM have no network code: their only blocking calls go to local servers that are themselves short and bounded.

## Run the end-to-end test
Duration: 8:00

The repository ships a script that rebuilds the image, boots QEMU, and runs the full scenario list against real SLM and real message passing:

```bash
cd TETHER/qnx
./tests/run_all_qnx.sh
```

What it does, in order (from the script):

```bash
./target/stop-qemu.sh
./target/build-image.sh 2>&1 | grep -E 'error|warning|image built'
HEADLESS=1 ./target/run-qemu.sh
# waits for /dev/name/local/tether/envelope over ssh, then:
./tests/integration_qnx.sh
```

The test covers: unit tests on the target, an unauthorised actuation refused (`EPERM`), driving, a latency-triggered MRM, a link-loss MRM, killing `tether-video` mid-MRM, killing `tether-envelope` while driving, SLM restarts, and verification of the SHA-256 hash chain of the event log on the target. The script's exit code is the test's result.

At the end you can verify the recorder's keyed log yourself:

```bash
./target/qnx-ssh.sh /data/tether/bin/tether-verify /data/tether/log/events.log
```

```
OK: 63 events, keyed chain intact and ends at the authenticated head (record 63)
```

For the full demo with the operator pages, mission view and the scripted scenario:

```bash
scripts/tether.sh up      # build, image, boot QNX, station; prints every URL
scripts/tether.sh demo    # the hands-free demo
scripts/tether.sh down    # stop the Tether VM and station
```

> aside negative
> If a test fails with timing-related MRMs, check the host load first (the script prints it). QEMU on a busy laptop under nested virtualisation can stall a vCPU for tens of milliseconds. Tether fails safe by design, so those stalls look like a degraded link.

## Wrap-up and further reading
Duration: 3:00

You have now met, in one small system:

- Synchronous message passing, with the `_IO_CONNECT` handling that `name_attach` servers need, and **priority inheritance** that you observed with `pidin`
- Timer pulses for a periodic loop with overrun counting
- `SCHED_FIFO`, CPU runmasks and `SCHED_SPORADIC` budgets
- A resource manager with `io_write`, `io_read` and `io_devctl`
- A watchdog that counts its own ticks, to survive VM stalls
- SLM with stateless dependencies and `restart` repair
- Authorisation with `ConnectClientInfoExt` and dropping privileges after init
- Keeping a real-time loop off the disk

### Where to go next

- Tighten the generated policy further (for example per-path rules for `/dev/tether/latency` writers)
- Add `SCHED_SPORADIC` to the recorder and measure what happens under a flood (`kill -USR1`)
- Change `a_brake` in `qnx/include/tether.h` and watch `v_max` and the mission-view cone change
- Run the soak test: `node tools/autodrive.js --scenario soak --minutes 30`

### Documentation

The QNX OS 8.0 documentation is at https://www.qnx.com/developers/docs/. Useful starting points:

- System Architecture, interprocess communication: https://www.qnx.com/developers/docs/8.0/com.qnx.doc.neutrino.sys_arch/topic/ipc.html
- System Architecture, resource managers: https://www.qnx.com/developers/docs/8.0/com.qnx.doc.neutrino.sys_arch/topic/resource.html
- For SLM (System Launch and Monitor), `SCHED_SPORADIC` and `mkqnximage`, search the documentation home for those names; they are not deep-linked here.

### Reminder

TETHER's numbers are the network's and video pipeline's, measured by TETHER. This project does not publish QNX benchmarks or comparisons with other operating systems. QNX is a trademark of BlackBerry Limited; this project is not affiliated with BlackBerry or QNX. Code is licensed under Apache-2.0.
