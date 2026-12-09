/*
 * tether-verify: check the recorder's keyed hash chain and its authenticated head.
 *   tether-verify [-k key] [-H head] [log]
 *   defaults: /data/tether/keys/recorder.key, <log>.head, /data/tether/log/events.log
 * Exit 0 if intact, 1 if tampered or truncated, 2 on usage/IO errors.
 * Without a key only the structure is checked, and the tool says so.
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tether.h"
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv)
{
    const char *keypath = "/data/tether/keys/recorder.key", *head = NULL;
    int opt, unkeyed = 0;
    while ((opt = getopt(argc, argv, "k:H:u")) != -1) {
        if (opt == 'k') keypath = optarg;
        if (opt == 'H') head = optarg;
        if (opt == 'u') unkeyed = 1;
    }
    const char *path = optind < argc ? argv[optind] : "/data/tether/log/events.log";
    static char hb[512];
    if (!head) { snprintf(hb, sizeof(hb), "%s.head", path); head = hb; }
    uint8_t key[32];
    const uint8_t *k = NULL;
    if (!unkeyed) {
        if (tether_load_key(keypath, key) != 0) {
            fprintf(stderr, "cannot read key %s (use -k, or -u for an unkeyed structural check)\n", keypath);
            return 2;
        }
        k = key;
    }
    int bad = 0;
    char err[200];
    int n = tether_chain_verify_file(path, k, k ? head : NULL, &bad, err, sizeof(err));
    if (n < 0) { fprintf(stderr, "%s\n", err); return 2; }
    if (bad) { printf("TAMPERED: %s (%d valid events before it)\n", err, n); return 1; }
    if (k) printf("OK: %d events, keyed chain intact and ends at the authenticated head (record %d)\n", n, n);
    else   printf("STRUCTURE OK: %d events (unkeyed check: authenticity and completeness NOT verified)\n", n);
    return 0;
}
