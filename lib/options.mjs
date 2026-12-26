import { didYouMean } from "./cli.mjs";

// A misspelled option would otherwise do nothing, and nobody would know.
export function knownOptions(name, options, known) {
  for (const key of Object.keys(options)) {
    if (!known.includes(key)) throw new TypeError(`${name}: unknown option ${key}${didYouMean(key, known)}`);
  }
}
