# Snapshot security review

Three independent AI reviewers examined the development tree at the
streaming recovery change (`8c91464`). This was an internal source review.
The fixes below were tested afterward. No external auditor has evaluated
the implementation.

## Scope and assumptions

The reviews covered TDSEAL01 framing, key handling, rotation and streaming,
native and packed snapshot capture and restore, aliases, cache entries,
and local, OCI and S3 storage. They assume trusted local directories,
trusted guest publishers and a separately obtained digest. A valid digest
does not make it safe to load an unknown VM into the emulator.

The reviewers did not audit Node, the emulator, external dependencies,
storage services or the host OS. Testing used disposable guests and local
services. It did not cover production deployments, side channels, process
memory disclosure or power loss.

## Findings and changes

- **Medium — plaintext uploads.** An input replaced after capture could
  send unintended bytes before the final checksum failed. A pinned alias
  protected the manifest but could still point to changed payload files.
  Native and OCI layout pushes now validate a private copy before making
  network requests and upload from that copy. Tests cover corruption before
  push and a source change during upload. This costs one temporary copy.
- **Low — local files.** Some size checks preceded a second pathname lookup.
  Bounded reads now validate and read the same opened regular file, reject
  extra data and clear the buffer on read failure. Snapshot writers now
  request private file modes for native and packed output. Keep parent
  directories private, including the system temporary directory used for
  staging, or use a trusted shared temporary directory with sticky-bit protection.
- **Low — transport handling.** Malformed credential headers could surface
  sensitive values in a client error. OCI bearer tokens, S3 access IDs and
  session tokens now receive character checks with fixed error messages.
  OCI also cancels unused upload response bodies.

The reviewers reported no high-severity findings. They found no bypass of
record authentication or restore digest checks in the paths examined.
This is limited evidence about the code reviewed.

## Verification and remaining risks

A [reference export](../test/fixtures/tdseal01.json) generated independently
with Python cryptography checks interoperability with the Node decoder for
a single record per role. Multipart tests cover split tags, short tails,
wrong keys, cancellation, truncation, appended data and a failed final
transport digest. The decoder releases records only after successful
[authenticated decryption](https://nodejs.org/api/crypto.html#decipherfinaloutputencoding).
See the [format notes](snapshot-encryption.md#experimental-tdseal01-format)
for nonce construction and key derivation.

Imported key permissions remain the operator's responsibility. Limit remote
operation duration with an abort signal. A stalled pull can retain a derived
key in memory and private plaintext staging until cancelled. An abrupt exit
can leave temporary files behind. Host test commands inherit the caller's
environment, so use trusted commands and remove unneeded credentials first.
Seek external review before using this experimental format for sensitive
workloads.
