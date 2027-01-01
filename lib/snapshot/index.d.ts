/** Experimental: names and options can change until version 1.0. */
import type { RestoreOptions } from "../index.js";
export { save, restore, fixture } from "../index.js";

export interface Alias { name: string; kind?: "cache" | "pack"; dir: string; revision: string }
/** An alias whose file cannot be read. It can still be removed. */
export interface DamagedAlias { name: string; problem: string; dir?: undefined; revision?: undefined }
export function alias(name: string, source: string, options?: { packDigest?: string }): Promise<Alias>;
export function aliases(): Promise<(Alias | DamagedAlias)[]>;
export function unalias(name: string): Promise<Alias | DamagedAlias>;

export interface SavedSnapshot {
  dir: string;
  /** Its alias, such as "@demo". */
  name?: string;
  title?: string;
  docker: boolean;
  mem?: number;
  bytes: number;
  saved: string;
  /** The versions it was saved with. Older snapshots know only Node.js. */
  made: { node: string; tinydock?: string; emulator?: string; image?: string };
  /** Undefined if the VM image or emulator is not downloaded yet. */
  works?: boolean;
  needs?: string[];
}
/** The snapshots that were saved on this computer, and those in folders. */
export function list(options?: { dist?: string; folders?: string[] }): Promise<SavedSnapshot[]>;

/** Runs a command with DOCKER_HOST set to a restored VM. With files, once for each file. */
export function runTests(ref: string, argv: string[], options?: RestoreOptions & { files?: string[]; jobs?: number; cwd?: string; env?: Record<string, string> }): Promise<unknown>;

interface Keyed { keyFile: string; signal?: AbortSignal }
export function generateKey(keyFile: string): Promise<void>;
export function encrypt(ref: string, destination: string, options: Keyed): Promise<{ path: string; revision: string }>;
export function decrypt(source: string, destination: string, options: Keyed & { digest?: string }): Promise<{ path: string; revision: string }>;
export function rekey(source: string, destination: string, options: Keyed & { newKeyFile: string; digest?: string }): Promise<{ path: string; revision: string }>;
export function pushEncrypted(source: string, target: string, options: Keyed): Promise<unknown>;
export function pullEncrypted(source: string, destination: string, options: Keyed): Promise<unknown>;
