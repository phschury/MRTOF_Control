#include <arpa/inet.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/file.h>
#include <termios.h>
#include <unistd.h>

#include <chrono>
#include <iostream>
#include <regex>
#include <stdexcept>
#include <system_error>

using namespace std::chrono;
using Clock = steady_clock;
using std::string;

struct Descriptor {
    int fd;
    explicit Descriptor(int n) : fd(n) {}
    Descriptor(const Descriptor&) = delete;
    Descriptor& operator=(const Descriptor&) = delete;
    ~Descriptor() { close(fd); }
};

int checked(int result, const char* action) {
    if (result < 0) throw std::system_error(errno, std::generic_category(), action);
    return result;
}

void nonblocking(int fd) {
    int flags = checked(fcntl(fd, F_GETFL), "get flags");
    checked(fcntl(fd, F_SETFL, flags | O_NONBLOCK), "set flags");
}

void configure(int fd) {
    checked(flock(fd, LOCK_EX | LOCK_NB), "lock serial device");
    termios mode{};
    checked(tcgetattr(fd, &mode), "get serial settings");
    cfmakeraw(&mode);
    mode.c_cflag &= ~(CSTOPB | CRTSCTS);
    mode.c_cflag |= CLOCAL | CREAD;
    mode.c_iflag &= ~(IXOFF | IXANY);
    checked(cfsetspeed(&mode, B9600), "baud rate");
    checked(tcsetattr(fd, TCSAFLUSH, &mode), "set serial settings");
}

void ready(int fd, short events, Clock::time_point deadline) {
    pollfd p{fd, events, 0};
    auto ms = ceil<milliseconds>(deadline - Clock::now()).count();
    if (ms <= 0 || !checked(poll(&p, 1, static_cast<int>(ms)), "poll"))
        throw std::runtime_error("timeout");
    if (!(p.revents & events)) throw std::runtime_error("disconnected");
}

void sendAll(int fd, const string& bytes, Clock::time_point deadline) {
    size_t pos = 0;
    while (pos < bytes.size()) {
        ready(fd, POLLOUT, deadline);
        auto n = write(fd, bytes.data() + pos, bytes.size() - pos);
        if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (n <= 0) throw std::runtime_error("write failed");
        pos += n;
    }
}

string line(int fd, size_t limit, Clock::time_point deadline) {
    string result;
    while (result.size() <= limit) {
        ready(fd, POLLIN, deadline);
        char c;
        auto n = read(fd, &c, 1);
        if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (n <= 0) throw std::runtime_error("disconnected");
        if (c == '\n') {
            if (!result.empty() && result.back() == '\r') result.pop_back();
            return result;
        }
        if (c != '\r' && (c < 32 || c > 126)) throw std::runtime_error("invalid byte");
        if (!result.empty() && result.back() == '\r') throw std::runtime_error("embedded CR");
        result += c;
    }
    throw std::runtime_error("line too long");
}

string exchangeSCPI(int usb, const string& command) {
    auto end = Clock::now() + 5s;
    sendAll(usb, command + "\r\n", end);
    if (line(usb, 1024, end) != command) throw std::runtime_error("serial echo mismatch");
    auto reply = line(usb, 4096, end);
    if (reply.empty()) throw std::runtime_error("empty response");
    return reply;
}

bool monitorQuery(const string& command) {
    // Allow only specific non-mutating queries, including channel lists.
    static const std::regex query(
        R"((\*IDN\?|:?(MEAS:(VOLT|CURR)|READ:(VOLT|CURR)(:MODE(:LIST)?)?|READ:CHAN:STAT|CONF:OUTP:(MODE|POL)(:LIST)?)\? +\(@[0-3]([,-][0-3])*\)))",
        std::regex::icase);
    return std::regex_match(command, query);
}

// Refuse competing connections while the current session owns the instrument.
void awaitRequest(int client, int listener) {
    auto end = Clock::now() + 30s;
    pollfd fds[] = {{client, POLLIN, 0}, {listener, POLLIN, 0}};
    for (;;) {
        auto left = ceil<milliseconds>(end - Clock::now()).count();
        if (left <= 0 || poll(fds, 2, static_cast<int>(left)) <= 0)
            throw std::runtime_error("idle");
        if (fds[1].revents & POLLIN) {
            Descriptor other(accept(listener, nullptr, nullptr));
            if (other.fd >= 0) write(other.fd, "ERR busy\n", 9);
        }
        if (fds[0].revents) return;
    }
}

void serve(int client, int usb, bool writes, int listener) {
    for (;;) {
        string request;
        try {
            awaitRequest(client, listener);
            request = line(client, 512, Clock::now() + 5s);
        } catch (const std::exception&) { return; }
        string reply;
        if (request.empty() || request.find(';') != string::npos ||
            request.find_first_not_of(' ') == string::npos) {
            reply = "ERR expected one SCPI command";
        } else if (!writes && !monitorQuery(request)) {
            reply = "ERR read-only";
        } else {
            if (request.find('?') == string::npos) request += ";*OPC?";
            // Losing serial framing makes subsequent responses ambiguous.
            // Stop the process instead of retrying or accepting another write.
            try {
                reply = exchangeSCPI(usb, request);
            } catch (...) {
                try { sendAll(client, "ERR serial failure, outcome unknown\n", Clock::now()+1s); }
                catch (...) {}
                throw;
            }
        }
        try { sendAll(client, reply + "\n", Clock::now()+2s); }
        catch (const std::exception&) { return; }
    }
}

int main(int argc, char** argv) try {
    signal(SIGPIPE, SIG_IGN);
    string host = "127.0.0.1", device;
    int port = 5002;
    bool writes = false;
    for (int i = 1; i < argc; ++i) {
        string arg = argv[i];
        if (arg == "--allow-writes") writes = true;
        else if (arg == "--device" && i+1 < argc) device = argv[++i];
        else if (arg == "--bind" && i+1 < argc) host = argv[++i];
        else if (arg == "--port" && i+1 < argc) {
            string value = argv[++i];
            if (!std::regex_match(value, std::regex("[0-9]{1,5}")) ||
                (port = std::stoi(value)) > 65535)
                throw std::runtime_error("invalid port");
        } else throw std::runtime_error("invalid option: " + arg);
    }
    if (device.empty()) throw std::runtime_error(
        "usage: nhr-server --device PATH [--bind IPv4] [--port 5002] [--allow-writes]");
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    if (inet_pton(AF_INET, host.c_str(), &addr.sin_addr) != 1)
        throw std::runtime_error("invalid IPv4 address");
    Descriptor listener(checked(socket(AF_INET, SOCK_STREAM, 0), "socket"));
    int reuse = 1;
    checked(setsockopt(listener.fd, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof reuse), "reuse");
    checked(bind(listener.fd, reinterpret_cast<sockaddr*>(&addr), sizeof addr), "bind");
    socklen_t len = sizeof addr;
    checked(getsockname(listener.fd, reinterpret_cast<sockaddr*>(&addr), &len), "address");
    Descriptor usb(checked(open(device.c_str(), O_RDWR | O_NOCTTY | O_NONBLOCK), "open serial"));
    configure(usb.fd);
    auto id = exchangeSCPI(usb.fd, "*IDN?");
    if (!std::regex_search(id, std::regex("^iseg[^,]*, *(NHR|NR[0-9])", std::regex::icase)))
        throw std::runtime_error("unexpected device: " + id);
    checked(listen(listener.fd, 4), "listen");
    std::cout << id << " | " << (writes ? "WRITES ENABLED" : "read-only")
              << " | " << host << ":" << ntohs(addr.sin_port) << std::endl;
    for (;;) {
        Descriptor client(checked(accept(listener.fd, nullptr, nullptr), "accept"));
        nonblocking(client.fd);
        serve(client.fd, usb.fd, writes, listener.fd);
    }
} catch (const std::exception& error) {
    std::cerr << "nhr-server: " << error.what() << '\n';
    return 1;
}
