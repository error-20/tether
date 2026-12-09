/* SPDX-License-Identifier: Apache-2.0 */
#ifndef EVQ_H
#define EVQ_H
#include "tether.h"
int  evq_start(int worker_prio);
void evq_post(const char *type, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
#endif
