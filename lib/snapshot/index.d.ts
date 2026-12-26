/** Experimental: names and options can change until version 1.0. */
import type { RestoreOptions } from "../index.js";
export { save, restore, fixture } from "../index.js";

export interface Alias { name: string; kind?: "cache" | "pack"; dir: string; revision: string }
export function alias(name: string, source: string, options?: { packDigest?: string }): Promise<Alias>;
export function aliases(): Promise<Alias[]>;
export function unalias(name: string): Promise<Alias>;

/** Runs a command with DOCKER_HOST set to a restored VM. With files, once for each file. */
export function runTests(ref: string, argv: string[], options?: RestoreOptions & { files?: string[]; jobs?: number; cwd?: string; env?: Record<string, string> }): Promise<unknown>;

interface Keyed { keyFile: string; signal?: AbortSignal }
export function generateKey(keyFile: string): Promise<void>;
export function encrypt(ref: string, destination: string, options: Keyed): Promise<{ path: string; revision: string }>;
export function decrypt(source: string, destination: string, options: Keyed & { digest?: string }): Promise<{ path: string; revision: string }>;
export function rekey(source: string, destination: string, options: Keyed & { newKeyFile: string; digest?: string }): Promise<{ path: string; revision: string }>;
export function pushEncrypted(source: string, target: string, options: Keyed): Promise<unknown>;
export function pullEncrypted(source: string, destination: string, options: Keyed): Promise<unknown>;
