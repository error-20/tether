/* SPDX-License-Identifier: Apache-2.0 */
#include "udp.h"
#include "tipc.h"
#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
#include <netinet/in.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include <fcntl.h>

/* "-s /path/file" reads the station address from a file (first token). */
const char *udp_station_arg(const char *arg)
{
    static char buf[128];
    if (!arg || arg[0] != '/') return arg;
    FILE *f = fopen(arg, "r");
    if (!f) { tlog("cannot read %s, using 10.0.2.2", arg); return "10.0.2.2"; }
    char line[256];
    buf[0] = 0;
    while (fgets(line, sizeof(line), f)) {
        if (line[0] == '#' || line[0] == '\n') continue;
        if (sscanf(line, "%127s", buf) == 1) break;
    }
    fclose(f);
    return buf[0] ? buf : "10.0.2.2";
}

int udp_client(const char *host, int port)
{
    struct addrinfo hints, *res = NULL;
    char ps[16];
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_DGRAM;
    snprintf(ps, sizeof(ps), "%d", port);
    int rc = getaddrinfo(host, ps, &hints, &res);
    if (rc != 0 || !res) { tlog("resolve %s: %s", host, gai_strerror(rc)); return -1; }
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) { freeaddrinfo(res); return -1; }
    if (connect(fd, res->ai_addr, res->ai_addrlen) != 0) {
        tlog("connect %s:%d: %s", host, port, strerror(errno));
        close(fd); freeaddrinfo(res); return -1;
    }
    freeaddrinfo(res);
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
    return fd;
}

int udp_sendf(int fd, const char *fmt, ...)
{
    char buf[UDP_MAX];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    if (n < 0 || n >= (int)sizeof(buf)) return -1;
    return (int)send(fd, buf, (size_t)n, 0);
}

