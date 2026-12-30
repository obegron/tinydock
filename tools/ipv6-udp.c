// Static guest helper for ipv6-peers.sh (the image's BusyBox nc lacks UDP).
#include <arpa/inet.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    int server = argc == 1;
    int fd = socket(AF_INET6, SOCK_DGRAM, 0);
    struct sockaddr_in6 peer = { .sin6_family = AF_INET6, .sin6_port = htons(5000) };
    socklen_t len = sizeof(peer);
    char buf[8];
    alarm(10);
    if (fd < 0) return 1;
    if (server) {
        if (bind(fd, (struct sockaddr *)&peer, len)) return 2;
    } else {
        if (inet_pton(AF_INET6, argv[1], &peer.sin6_addr) != 1 ||
            connect(fd, (struct sockaddr *)&peer, len) || write(fd, "ping", 4) != 4) return 3;
    }
    if (recvfrom(fd, buf, sizeof(buf), 0, (struct sockaddr *)&peer, &len) != 4 ||
        memcmp(buf, server ? "ping" : "pong", 4)) return 4;
    if (server && sendto(fd, "pong", 4, 0, (struct sockaddr *)&peer, len) != 4) return 5;
    return 0;
}
