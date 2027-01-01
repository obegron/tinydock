// The way of tinydock exec into a VM. It leads over the VM's own network, like that of any
// other computer. A firewall in the VM, or a lost address, can close it. The agent in the VM
// needs no network ("the console" in messages), so the command then goes that way.
import { Duplex } from "node:stream";

export function frame(type, data = Buffer.alloc(0)) {
  data = Buffer.from(data);
  const head = Buffer.alloc(5);
  head.write(type, "latin1");
  head.writeUInt32LE(data.length, 1);
  return Buffer.concat([head, data]);
}

export function frames(onFrame) {
  let rest = Buffer.alloc(0);
  return chunk => {
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    while (rest.length >= 5) {
      const end = 5 + rest.readUInt32LE(1);
      if (rest.length < end) return;
      onFrame(String.fromCharCode(rest[0]), rest.subarray(5, end));
      rest = rest.subarray(end);
    }
  };
}

const INPUT = 256 * 1024, OUTPUT = 8 * 2 ** 20; // what may pass over the console
const quote = text => `'${text.replaceAll("'", "'\\''")}'`;

// Says what the VM's network lacks, and then who has the command. tdio exec closes its
// listening socket before it runs one, and it stands still while this looks. So:
//   in     somebody is connected: it is only slow
//   ran    the command has begun, and its answer is lost. It must not run again
//   free   it has not begun, and now cannot any more
const claim = (ip, port, token) => `if ! ip link show dev eth0 | grep -q "[<,]UP[,>]"; then echo down
elif ! ip -4 -o addr show dev eth0 | grep -qF " ${ip}/"; then echo address
elif ! ip -4 route get 10.0.2.2 2>/dev/null | grep -q " dev eth0 "; then echo route
else echo firewall
fi
# The kernel's list can miss an entry while others come and go.
listens() { for i in 1 2 3; do netstat -tln | grep -q ":${port} " && return; done; return 1; }
pid=$(pgrep -f "^tdio exec ${token}" | head -1)
if [ "$pid" ] && kill -STOP "$pid" 2>/dev/null; then
  until grep -q "^State:.[TZ]" "/proc/$pid/status" 2>/dev/null || [ ! -d "/proc/$pid" ]; do usleep 1000; done
fi
if netstat -tn | grep -q ":${port} .*ESTABLISHED"; then echo in
elif [ "$pid" ] && listens; then kill -KILL "$pid"; echo free; exit 0
else echo ran
fi
[ -z "$pid" ] || kill -CONT "$pid" 2>/dev/null
exit 0`;

const REASONS = {
  down: () => "because its network card eth0 is switched off",
  address: ip => `because its eth0 no longer has the address ${ip}`,
  route: () => "because it has no route to 10.0.2.2, where tinydock comes from",
  firewall: () => "perhaps because of a firewall rule in it",
};
const repair = (missing, ip) => `To repair it:
  tinydock exec "${missing === "firewall" ? "iptables -I INPUT -s 10.0.2.2 -j ACCEPT"
    : `ip link set eth0 up; ip addr replace ${ip}/24 dev eth0; ip route replace default via 10.0.2.2`}"
`;

// Its output comes at the end, in base64: after a line with "-", and errors after another.
// Before them, the shell itself may say something, such as Terminated.
const overConsole = ({ cwd, term, args, input, file }) => `d=$(mktemp -d) || exit 1
base64 -d >"$d/in" <<'TINYDOCK_END'
${input.toString("base64").replace(/.{76}/g, "$&\n")}
TINYDOCK_END
(
  cd ${quote(cwd || "/root")} || exit 126
  export TERM=${quote(term)} HOME="\${HOME:-/root}"
  exec setsid sh -c 'echo $$ >"$0"; exec "$@"' ${file} env ${args.map(quote).join(" ")}
) <"$d/in" >"$d/out" 2>"$d/errors"
rc=$?
rm -f ${file}
[ "$(($(stat -c %s "$d/out") + $(stat -c %s "$d/errors")))" -le ${OUTPUT} ] || { echo "tinydock: only the first ${OUTPUT / 2 ** 20} MiB of the output fit through the console" >>"$d/more"; }
echo -
head -c ${OUTPUT} "$d/out" | base64
echo -
{ head -c ${OUTPUT} "$d/errors"; [ ! -f "$d/more" ] || cat "$d/more"; } | base64
rm -r "$d"
exit $rc`;

export class Session extends Duplex {
  #vm; #socket; #where; #timer; #way = "network"; #kept = []; #size = 0; #waiting; #take; #file; #ended = false; #closed = false;

  // where: { ip, port, token, console }. console: false if the command must not go that way
  constructor(vm, socket, where, patience = vm.lockedOut ? 1500 : 4000) {
    super({ allowHalfOpen: false });
    this.#vm = vm; this.#socket = socket; this.#where = where;
    socket.on("data", data => {
      if (this.#way !== "network") return;
      this.#arrived();
      if (!this.push(data)) socket.pause();
    });
    socket.on("end", () => { if (this.#way === "network") this.push(null); });
    socket.on("drain", () => this.#next());
    socket.on("error", () => {});
    // Whoever reads can be slow, and gets what has arrived first. Then the stream ends by itself.
    socket.on("close", () => {
      this.#closed = true;
      if (this.#way !== "network") return;
      if (!socket.readableEnded) this.push(null);
      this.#next();
    });
    this.#look(patience);
  }

  _read() { this.#socket.resume(); }
  _write(chunk, encoding, done) {
    if (this.#way !== "network") { this.#take?.(chunk); return done(); }
    if (this.#kept) {
      this.#size += chunk.length;
      // More input than can pass over the console: only its start is needed, to say so.
      if (this.#size <= INPUT + 2 ** 17) this.#kept.push(Buffer.from(chunk));
    }
    if (this.#closed || this.#socket.write(chunk)) done(); else this.#waiting = done;
  }
  _final(done) { if (this.#way === "network") this.#socket.end(); done(); }
  _destroy(error, done) {
    clearTimeout(this.#timer);
    if (this.#file && !this.#ended) this.#signal("HUP");
    if (this.#closed) return done(error);
    this.#socket.once("close", () => done(error)).destroy();
  }

  #next() { const done = this.#waiting; this.#waiting = undefined; done?.(); }
  #arrived() {
    clearTimeout(this.#timer);
    this.#vm.lockedOut = false;
    this.#kept = undefined;
  }
  #signal(name) { this.#vm.run(`pid=$(cat ${this.#file} 2>/dev/null) && kill -${name} -- "-$pid"`).catch(() => {}); }
  #end(code) {
    const data = Buffer.alloc(4);
    data.writeInt32LE(code);
    this.push(frame("X", data));
    this.push(null);
  }

  #look(patience) {
    this.#timer = setTimeout(async () => {
      const { ip, port, token } = this.#where;
      const { rc, output = "" } = await this.#vm.run(claim(ip, port, token)).catch(() => ({}));
      const [missing, state] = output.trim().split("\n"), reason = REASONS[missing]?.(ip);
      if (rc !== 0 || !reason || this.destroyed || this.#socket.bytesRead) return;
      if (state === "in") {
        // With such a network, no answer will come. See whether the command has ended by then.
        if (missing !== "firewall") this.#look(4000); else this.#vm.lockedOut = false;
        return;
      }
      this.#vm.lockedOut = true;
      this.#way = "console";
      this.#socket.destroy();
      if (this.#where.console === false && state !== "ran") {
        this.push(frame("F", `tinydock: no answer comes over the VM's network, ${reason}. The command has not begun.\n${repair(missing, ip)}`));
        this.#end(125);
      } else if (state === "ran") {
        this.push(frame("F", `tinydock: the command has begun, but its answer cannot leave the VM, ${reason}.
What it said is lost. The next commands go over the VM's console. ${repair(missing, ip)}`));
        this.#end(125);
      } else await this.#overConsole(missing, reason);
      this.#next();
    }, patience).unref();
  }

  async #overConsole(missing, reason) {
    const input = [], say = (type, text) => this.push(frame(type, tty ? text.replaceAll("\n", "\r\n") : text));
    let start, complete = false, tty = false;
    const read = frames((type, data) => {
      if (type === "S") {
        const [cwd, term, ...args] = data.subarray(5, -1).toString().split("\0");
        start = { cwd, term, args };
        tty = data[0] === 1;
      } else if (type === "I") input.push(Buffer.from(data));
      else if (type === "E") complete = true;
      else if (type === "K" && this.#file) this.#signal("TERM"); // the agent's programs ignore SIGINT
    });
    const large = this.#size > INPUT + 2 ** 17;
    for (const chunk of this.#kept ?? []) read(chunk);
    this.#kept = undefined;
    this.#take = large ? undefined : read;
    const typed = tty ? 0 : input.reduce((sum, data) => sum + data.length, 0);
    const refuse = !start ? "it has not arrived" : !start.args.length ? "a shell needs the network" : large || typed > INPUT ? `it has more than ${INPUT / 1024} KiB of input` : typed && !complete ? "its input has not ended yet" : undefined;
    say("F", `tinydock: no answer comes over the VM's network, ${reason}.\n`);
    if (refuse) {
      say("F", `This cannot go over the VM's console instead: ${refuse}. Single commands can.\n${repair(missing, this.#where.ip)}`);
      return this.#end(125);
    }
    say("F", "The command goes over the VM's console instead: without a terminal, and its output comes at the end.\n" + repair(missing, this.#where.ip));
    this.#file = `/run/tinydock-console-${this.#where.token.slice(0, 16)}`;
    try {
      const { rc, output } = await this.#vm.run(overConsole({ ...start, file: this.#file, input: tty ? Buffer.alloc(0) : Buffer.concat(input) }));
      this.#ended = true;
      const [, out, errors] = output.split(/^-$/m);
      if (errors === undefined) throw new Error(`the console gave no result: ${output.trim()}`);
      for (const [type, encoded] of [["O", out], ["F", errors]]) {
        const data = Buffer.from(encoded, "base64");
        const text = tty ? Buffer.from(data.toString("latin1").replaceAll("\n", "\r\n"), "latin1") : data;
        for (let i = 0; i < text.length; i += 65536) this.push(frame(type, text.subarray(i, i + 65536)));
      }
      this.#end(rc);
    } catch (error) {
      this.#ended = true;
      say("F", `tinydock: ${error.message}\n`);
      this.#end(125);
    }
  }
}
