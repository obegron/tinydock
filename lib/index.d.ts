/// <reference lib="esnext.disposable" />
import type { Duplex } from "node:stream";

/** Experimental: names and options can change until version 1.0. */

/** An address on this computer that leads to a port of a container. */
export interface Endpoint { host: string; port: number }

export interface RunningVM {
  /** For DOCKER_HOST, such as tcp://127.0.0.1:41234. Undefined without Docker. */
  readonly dockerHost?: string;
  /** Runs a shell script as root in the VM, outside its containers. Rejects with exitCode and output when it fails. */
  exec(script: string): Promise<string>;
  /** Opens a free port on this computer for a published port of a container. port is the one inside the container. */
  endpoint(container: string, port: number): Promise<Endpoint>;
  /** Remembers the VM as it is now: containers, their data and memory. Ends connections to the VM. */
  checkpoint(name?: string): Promise<{ ms: number; bytes: number }>;
  /** Goes back to the checkpoint, as often as you like. Ends connections to the VM. clock: its clock goes back too. */
  reset(name?: string, options?: { clock?: boolean }): Promise<{ ms: number }>;
  /** Stops the whole VM with its clock, so nothing in it runs into a timeout. */
  pause(): Promise<void>;
  resume(): Promise<void>;
  /** Sets the clock of the VM and its containers: a Date, "2026-12-31 23:59:50" (UTC), "+3d", or "now" for the real time. */
  clock(when?: Date | number | string): Promise<{ time: string; offset: number }>;
  /** Its name in tinydock list. */
  readonly name?: string;
  /** Stops the VM. Can be called more than once. */
  close(): Promise<void>;
  /** Resolves when the VM has ended, with the reason if it ended by itself. */
  readonly closed: Promise<unknown>;
  [Symbol.asyncDispose](): Promise<void>;
}

interface Common {
  /** What the VM can reach: "none", or a list such as "pypi.org:443,*.example.com:443". Default: everything this computer can. */
  network?: string;
  /** false: does not translate the code that runs most. Uses less memory, and long work takes longer. Default: true. */
  jit?: boolean;
  /** Another VM image folder. */
  dist?: string;
  /** Gets progress messages. */
  log?(message: string): void;
  /** Cancels the start, or stops the running VM. */
  signal?: AbortSignal;
}

export interface StartOptions extends Common {
  /** false: plain Linux, which starts faster. Default true. */
  docker?: boolean;
  /** Memory in MiB. Default 1536, at most 8192. */
  mem?: number;
  /** Disk image that keeps images, containers and volumes, or the whole system with docker: false. Created if missing. */
  disk?: string;
  /** Size of a new disk image. Default "20G". */
  diskSize?: string;
  /** Folder of this computer that containers can mount. It is at /mnt/host in the VM. */
  share?: string;
  /** A file that decides how HTTP and HTTPS addresses answer. Nothing leaves the VM then, or with another `network` nothing to the hosts in the file. See tinydock mock --help. */
  mock?: string;
  /** Port of the Docker API. Default 0: a free one. */
  port?: number;
  /** Address for the Docker API and published ports. Default 127.0.0.1. */
  bind?: string;
  /** For tinydock list and exec. */
  name?: string;
}

/** Starts a VM. Downloads the VM image and the emulator once. */
export function start(options?: StartOptions): Promise<RunningVM>;

export interface SaveOptions extends Common {
  /** false: plain Linux, which starts faster. Default true. */
  docker?: boolean;
  title?: string;
  /** An image to pull before exec. */
  pull?: string;
  /** A shell script that runs in the VM before the save. It stops at the first error (set -e). */
  exec?: string;
  /** Prepares the VM from this computer, for example with Testcontainers. An array is a command, such
   * as ["node", "start.js"]. It runs with DOCKER_HOST set, and containers with reuse stay. */
  prepare?: string[] | ((vm: { dockerHost: string; exec(script: string): Promise<string>; signal: AbortSignal }) => unknown);
  /** Memory in MiB, at most 3072. */
  mem?: number;
  disk?: string;
  diskSize?: string;
  /** Limit for exec or prepare. Default 10 minutes for exec. */
  setupTimeoutMs?: number;
  onSetupOutput?(text: string): void;
  onTiming?(event: unknown): void;
}

/** Saves a VM with everything that runs in it, in a new folder. */
export function save(dir: string, options?: SaveOptions): Promise<{ path: string; id: string; output: string }>;

export interface RestoreOptions extends Common {
  packDigest?: string;
  /** Other ports on this computer, as "HOST:PUBLISHED". */
  map?: string[];
  /** Port of the Docker API, 0 for a free one. This process serves it then, so do not wait for docker with execFileSync. */
  port?: number;
  /** For tinydock list and exec. */
  name?: string;
  /** Opens the published ports on this computer. Default true. */
  autoForward?: boolean;
  bind?: string;
  shareJit?: boolean;
  /** Keeps the unpacked memory for later restores, also in other processes of this user. Linux only. */
  keepMemory?: boolean;
  waitForReady?(vm: { dockerHost?: string; exec(script: string): Promise<string>; endpoint(container: string, port: number): Promise<Endpoint>; signal: AbortSignal }): unknown;
  onTiming?(event: unknown): void;
}

/** Starts a copy of a saved VM, in about a second. ref: a folder, "@name" or a digest. */
export function restore(ref: string, options?: RestoreOptions): Promise<RunningVM>;

export interface Fixture {
  /** Builds the VM if needed, and returns its folder. */
  ready(): Promise<string>;
  /** A fresh copy for one test. */
  restore(options?: RestoreOptions): Promise<RunningVM>;
  /** Runs a command with DOCKER_HOST set to a fresh copy, such as ["node", "--test"]. Gives its exit code. */
  test(argv: string[], options?: RestoreOptions & { files?: string[]; jobs?: number; cwd?: string; env?: Record<string, string> }): Promise<number>;
}

/** A saved VM that is built at its first use, and again when its options change. */
export function fixture(dir: string, options?: SaveOptions & {
  /** What else a change of should build it again. */
  key?: unknown;
  /** Files whose changes should build it again. */
  files?: string[];
}): Fixture;

/** What a terminal shows is read from it, and keys are written to it. It ends with its command. */
export interface Terminal extends Duplex {
  /** Tells the programs in it the new size. */
  resize(columns: number, rows: number): void;
  /** The exit code of the command. Rejects when the connection ends before. */
  readonly exited: Promise<number>;
}

/** Opens a terminal in a VM that runs already, also one of another process, as root and outside its containers. */
export function openTerminal(options?: {
  /** Its name in tinydock list. "NAME/2" is VM 2 of a cluster. Not needed if only one runs. */
  vm?: string;
  /** Default: a shell. A text with spaces is a line for the shell. */
  command?: string | string[];
  /** Folder in the VM. Default /root. */
  cwd?: string;
  /** Default 80. */
  columns?: number;
  /** Default 24. */
  rows?: number;
  /** TERM in the VM. Default xterm-256color. */
  term?: string;
}): Promise<Terminal>;
