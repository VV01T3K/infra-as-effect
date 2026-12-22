// Preloaded into QEMU: its user network (libslirp) opens every forwarded port with a queue of one connection, so a
// burst of them, as a deploy of several guests makes, overflowed it and the kernel dropped some.
#define _GNU_SOURCE
#include <dlfcn.h>

int listen(int fd, int backlog) {
  int (*real)(int, int) = (int (*)(int, int))dlsym(RTLD_NEXT, "listen");
  return real(fd, backlog < 1024 ? 1024 : backlog);
}
