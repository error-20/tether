/*
 * Real-time helpers: SCHED_FIFO, SCHED_SPORADIC, CPU runmasks, privilege drop.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

#include "tipc.h"
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <unistd.h>

#ifdef __QNXNTO__
#include <sys/neutrino.h>
#include <sys/syspage.h>
#endif

static char g_desc[96] = "default";
static unsigned g_mask;

int rt_fifo(int prio)
{
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = prio;
    int rc = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
    if (rc == 0) snprintf(g_desc, sizeof(g_desc), "SCHED_FIFO %d", prio);
    else snprintf(g_desc, sizeof(g_desc), "default (FIFO %d refused: %s)", prio, strerror(rc));
    return rc ? -1 : 0;
}

int rt_sporadic(int prio, int low_prio, unsigned budget_us, unsigned period_us, int max_repl)
{
#if defined(__QNXNTO__) && defined(SCHED_SPORADIC)
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = prio;
    sp.sched_ss_low_priority = low_prio;
    sp.sched_ss_max_repl = max_repl;
    sp.sched_ss_repl_period.tv_sec = period_us / 1000000u;
    sp.sched_ss_repl_period.tv_nsec = (long)(period_us % 1000000u) * 1000;
    sp.sched_ss_init_budget.tv_sec = budget_us / 1000000u;
    sp.sched_ss_init_budget.tv_nsec = (long)(budget_us % 1000000u) * 1000;
    int rc = pthread_setschedparam(pthread_self(), SCHED_SPORADIC, &sp);
    if (rc == 0)
        snprintf(g_desc, sizeof(g_desc), "SCHED_SPORADIC %d/%d budget %uus per %uus",
                 prio, low_prio, budget_us, period_us);
    else
        snprintf(g_desc, sizeof(g_desc), "default (SPORADIC refused: %s)", strerror(rc));
    return rc ? -1 : 0;
#else
    (void)prio; (void)low_prio; (void)budget_us; (void)period_us; (void)max_repl;
    snprintf(g_desc, sizeof(g_desc), "SCHED_OTHER (host: no SCHED_SPORADIC)");
    return 0;
#endif
}

int rt_ncpu(void)
{
#ifdef __QNXNTO__
    return _syspage_ptr->num_cpu;
#else
    long n = sysconf(_SC_NPROCESSORS_ONLN);
    return n > 0 ? (int)n : 1;
#endif
}

int rt_runmask(unsigned mask)
{
    int n = rt_ncpu();
    unsigned all = n >= 32 ? 0xffffffffu : ((1u << n) - 1u);
    if ((mask & all) == 0) return 0;     /* CPU not present: leave unrestricted */
    mask &= all;
#ifdef __QNXNTO__
    if (ThreadCtl(_NTO_TCTL_RUNMASK, (void *)(uintptr_t)mask) == -1) return -1;
#else
    cpu_set_t set;
    CPU_ZERO(&set);
    for (int i = 0; i < 32; i++) if (mask & (1u << i)) CPU_SET(i, &set);
    if (sched_setaffinity(0, sizeof(set), &set) != 0) return -1;
#endif
    g_mask = mask;
    return 0;
}

int rt_lock_memory(void)
{
#ifdef __QNXNTO__
    return mlockall(MCL_CURRENT | MCL_FUTURE);
#else
    /* Host (tests/CI): best effort only. With a small RLIMIT_MEMLOCK,
     * MCL_FUTURE makes every later thread stack fail to allocate (EAGAIN). */
    struct rlimit rl;
    if (getrlimit(RLIMIT_MEMLOCK, &rl) == 0 &&
        (rl.rlim_cur == RLIM_INFINITY || rl.rlim_cur >= (64u << 20)))
        return mlockall(MCL_CURRENT | MCL_FUTURE);
    return -1;
#endif
}

int rt_drop_privileges(int uid)
{
    if (uid <= 0) return 0;
    if (getuid() != 0) return 0;
    if (setgid((gid_t)uid) != 0) return -1;
    if (setuid((uid_t)uid) != 0) return -1;
    return 0;
}

void rt_describe(char *buf, size_t len)
{
    if (g_mask) snprintf(buf, len, "%s, runmask 0x%x", g_desc, g_mask);
    else snprintf(buf, len, "%s", g_desc);
}
