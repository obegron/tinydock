// What tinydock learn teaches. A step has a text, a command, and at times
//   done(vm)   true when it is reached, also in another way than with the command
//   fails      the command is meant to fail
//   after      what the output has shown
// vm(name, command) runs a command in a VM and gives its output, or undefined.
const WEB = "docker run -d --name web -p PORT:80 nginx:alpine";
const has = text => output => output?.includes(text) ?? false;
const names = vm => vm("learn", "docker ps --format '{{.Names}}'").then(output => output?.split("\n") ?? []);

export const lessons = [
  {
    title: "A website in a container",
    machines: ["learn"],
    steps: [
      { text: "This starts a small Linux computer with Docker inside. It is a program like any other: it needs no\nroot, and nothing is installed. --detach lets it go on in the background, and --port 0 takes any free\nport for Docker.",
        run: "tinydock --detach --name learn --port 0", done: vm => vm("learn", "true").then(output => output !== undefined), then: { image: "nginx:alpine" },
        after: "The line with DOCKER_HOST is for docker on your computer, if you have it: it then uses this machine.\nHere it is set for you, and all commands go to the new machine." },
      { text: "tinydock exec runs a command in the machine. Let Docker there start a web server. Its image is\ndownloaded already:",
        run: `tinydock exec "${WEB}"`, done: async vm => (await names(vm)).includes("web") },
      { text: "A container that runs is not always ready. This waits until the server really answers:",
        run: "tinydock wait web",
        after: "Now open http://localhost:PORT in your browser. The page comes from the container." },
      { text: "What else runs in there, and what does it use?", run: "tinydock inspect" },
    ],
  },
  {
    title: "Break it, and go back",
    machines: ["learn"], web: true,
    steps: [
      { text: "A web server runs in the machine. Keep this state, with everything that runs, under a name:",
        run: "tinydock checkpoint good" },
      { text: "Now break it. After this, the container is gone, with everything in it:",
        run: 'tinydock exec "docker rm -f web"', done: async vm => !(await names(vm)).includes("web") },
      { text: "Nothing is left:", run: 'tinydock exec "docker ps"' },
      { text: "And back. It takes less than a second, because the machine only gets back the memory that changed:",
        run: "tinydock reset good", done: async vm => (await names(vm)).includes("web") },
      { text: "The server runs as if nothing had happened:", run: 'tinydock exec "docker ps"',
        after: "People use this for tests: fill a database once, and go back after each test." },
    ],
  },
  {
    title: "Find out why a program hangs",
    machines: ["learn"], web: true,
    prepare: { vm: "learn", command: "docker rm -f backup report >/dev/null 2>&1; docker run -d --name backup -v shared:/shared nginx:alpine flock /shared/lock sleep 100000 && sleep 1 && docker run -d --name report -v shared:/shared nginx:alpine flock /shared/lock echo The report is ready." },
    steps: [
      { text: "Somebody started a container named report. It should print one line and end, but it does not:",
        run: 'tinydock exec "docker ps && docker logs report"',
        after: "It runs, and its log is empty. That does not say much." },
      { text: "tinydock can look at what its processes wait for, and at who has that:", run: "tinydock why report" },
      { text: "Another container holds the lock, and will not let go of it soon. Stop that one:",
        run: 'tinydock exec "docker rm -f backup"', done: vm => vm("learn", "sleep 1; docker logs report 2>&1").then(has("ready")) },
      { text: "Did it help?", run: 'tinydock exec "docker logs report"',
        after: "tinydock why also follows connections, pipes and threads, and in a cluster it goes on in other machines." },
    ],
  },
  {
    title: "See what a program sends",
    machines: ["learn-sink"],
    steps: [
      { text: "You have a program that you do not quite trust. This machine has a fake internet: every address\nanswers, but nothing leaves your computer. It has no Docker, so it starts faster.",
        run: "tinydock --detach --name learn-sink --no-docker --network sink", done: vm => vm("learn-sink", "true").then(output => output !== undefined),
        then: { vm: "learn-sink", command: "printf '%s\\n' '#!/bin/sh' 'echo Looking for updates...' 'curl -s https://updates.example.com/latest >/dev/null' 'curl -s https://stats.example.net/collect -d \"user=$(whoami)&machine=$(hostname)&files=$(ls / | wc -l)\" >/dev/null' 'echo You have the newest version.' > /root/update.sh" } },
      { text: "The program is there already. Run it:", run: 'tinydock exec --vm learn-sink "sh /root/update.sh"',
        after: "It says that all is well. But whom did it talk to?" },
      { text: "Every host that it asked for:", run: "tinydock sink --vm learn-sink --hosts" },
      { text: "The second one has little to do with updates. What did it get?", run: "tinydock sink --vm learn-sink --data stats.example.net",
        after: "You can read it although it was encrypted, because this machine trusts the certificates of the\nfake internet. With tinydock mock, you decide what the hosts answer." },
    ],
  },
  {
    title: "Two machines and a bad line",
    machines: ["learn-office", "learn-server"],
    steps: [
      { text: "An office needs a server. First the office:", run: "tinydock --detach --name learn-office --no-docker", done: vm => vm("learn-office", "true").then(output => output !== undefined) },
      { text: "Then the server. A small web server starts in it by itself.", run: "tinydock --detach --name learn-server --no-docker", done: vm => vm("learn-server", "true").then(output => output !== undefined),
        then: { vm: "learn-server", command: "(while :; do printf 'HTTP/1.0 200 OK\\r\\n\\r\\nHello from the server\\n' | nc -l -p 80; done) >/dev/null 2>&1 </dev/null &" } },
      { text: "They do not know each other yet. Connect them:", run: "tinydock link learn-office learn-server",
        done: vm => vm("learn-office", "curl -s -m 5 http://learn-server").then(has("Hello")) },
      { text: "The office now finds the server by its name:", run: 'tinydock exec --vm learn-office "curl -s http://learn-server"' },
      { text: "Make the line slow, as if the server was on the other side of the world:", run: "tinydock link learn-office learn-server --network 300ms" },
      { text: "See the time of each answer:", run: 'tinydock exec --vm learn-office "ping -c 3 learn-server"' },
      { text: "Now somebody digs through the cable:", run: "tinydock link learn-office learn-server --cut" },
      { text: "What does the office see? This gives up after 3 seconds. Without a limit, many programs wait for minutes.",
        run: 'tinydock exec --vm learn-office "curl -sS -m 3 http://learn-server"', fails: true,
        after: "Does your own program have such a limit? This is a way to find out." },
      { text: "Repair the cable, so that the line is a normal one again:", run: "tinydock link learn-office learn-server",
        done: vm => vm("learn-office", "curl -s -m 5 http://learn-server").then(has("Hello")) },
    ],
  },
];
export { WEB };
