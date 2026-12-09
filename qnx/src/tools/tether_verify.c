/*
 * tether-verify: check the recorder's hash chain.
 *   tether-verify /data/tether/events.log
 * Exit 0 if intact, 1 if tampered (prints the first bad line).
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tether.h"
#include <stdio.h>

int main(int argc, char **argv)
{
    const char *path = argc > 1 ? argv[1] : "/data/tether/events.log";
    int bad = 0;
    char err[160];
    int n = tether_chain_verify_file(path, &bad, err, sizeof(err));
    if (n < 0) { fprintf(stderr, "%s\n", err); return 2; }
    if (bad) {
        printf("TAMPERED: %s (%d valid events before it)\n", err, n);
        return 1;
    }
    printf("OK: %d events, SHA-256 chain intact\n", n);
    return 0;
}
