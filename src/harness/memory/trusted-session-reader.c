/* FD 3 is an already-authorized root supplied by the host. This helper assumes
 * the host excludes untrusted mutation of the root and all descendants. */
#define _DARWIN_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#include <sys/types.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

#define MAX_BYTES (16 * 1024 * 1024)

static int trusted_stat(int fd, int directory) {
    struct stat st;
    if (fstat(fd, &st) || st.st_uid != geteuid() || (st.st_mode & 0022)) return 0;
    if (directory) return S_ISDIR(st.st_mode);
    return S_ISREG(st.st_mode) && st.st_nlink == 1 && st.st_size >= 0 && st.st_size <= MAX_BYTES;
}

int main(int argc, char **argv) {
    if (argc != 2 || !argv[1][0] || argv[1][0] == '/' || !trusted_stat(3, 1)) return 11;
    char *name = strdup(argv[1]);
    if (!name) return 11;
    int dir = dup(3), file = -1, result = 11;
    if (dir < 0) goto done;
    char *part = name;
    for (;;) {
        char *slash = strchr(part, '/');
        if (slash) *slash = '\0';
        if (!*part || !strcmp(part, ".") || !strcmp(part, "..")) goto done;
        int flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
        if (slash) flags |= O_DIRECTORY;
        int next = openat(dir, part, flags);
        if (next < 0) goto done;
        if (!trusted_stat(next, slash != NULL)) { close(next); goto done; }
        close(dir);
        dir = -1;
        if (!slash) { file = next; break; }
        dir = next;
        part = slash + 1;
    }
    size_t total = 0;
    char buffer[16384];
    for (;;) {
        ssize_t n = read(file, buffer, sizeof buffer);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) goto done;
        if (!n) break;
        total += (size_t)n;
        if (total > MAX_BYTES) goto done;
        for (ssize_t pos = 0; pos < n;) {
            ssize_t written = write(STDOUT_FILENO, buffer + pos, (size_t)(n - pos));
            if (written < 0 && errno == EINTR) continue;
            if (written <= 0) goto done;
            pos += written;
        }
    }
    result = 0;
done:
    if (file >= 0) close(file);
    if (dir >= 0) close(dir);
    free(name);
    return result;
}
