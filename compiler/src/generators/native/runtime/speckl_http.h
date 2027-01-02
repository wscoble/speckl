/* HTTP/1.1 binding ABI. C turns bytes into an action; the core stays pure. */
#pragma once
#include <stddef.h>
#include <stdint.h>
#include "speckl_abi.h"

#define SPECKL_HTTP_NONE 0
#define SPECKL_HTTP_STATE 1
#define SPECKL_HTTP_QUERY 2
#define SPECKL_HTTP_ACTION 3

#define SPECKL_SRC_BODY 0
#define SPECKL_SRC_PATH 1
#define SPECKL_SRC_QUERY 2

#define SPECKL_P_INT 0
#define SPECKL_P_BOOL 1
#define SPECKL_P_STR 2

typedef struct SpecklHttpMatch {
  int kind;
  uint32_t action;
  uint32_t nargs;
  int src[SPECKL_MAX_PARAMS];
  int ptype[SPECKL_MAX_PARAMS];
  char field[SPECKL_MAX_PARAMS][64];
  char cap[SPECKL_MAX_PARAMS][128];
  char query[64];
} SpecklHttpMatch;

extern const int speckl_http_bound;
extern const int speckl_http_refuse;
extern const char *speckl_http_state_path;

int speckl_http_route_count(void);
int speckl_http_match(const char *method, const char *path, SpecklHttpMatch *out);
int speckl_http_query_json(const SpecklState *s, const char *name, char *buf, size_t n);

/* Handle one complete HTTP request. Writes a full HTTP response into out. */
int speckl_http_handle(SpecklState *s, const char *req, size_t req_len, char *out, size_t out_n);

int speckl_http_listen(int port);
int speckl_http_sim(uint64_t seed, uint64_t runs, uint64_t steps);
void speckl_http_request_stop(void);
