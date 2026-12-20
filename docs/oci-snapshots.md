# Snapshot storage, OCI and S3

Experimental. Only use trusted, disposable RAM-only guests. Anyone with
plaintext snapshot access can read guest memory, application data, keys and passwords.
Restores reuse kernel identity, credentials and random state. Avoid concurrent
clones, production workloads and public registries. A digest verifies bytes.
Obtain the digest from a publisher you trust over a separate trusted channel.

The standard `push` command uploads plaintext snapshot content. Native and
OCI layout pushes first verify a private copy in the system temporary
directory. Allow space for one snapshot and use a trusted temporary
filesystem suitable for guest secrets. Normal failures remove this copy.
A crash can leave a `td-push-*` directory containing plaintext. For
client-side encryption, see [encrypted OCI and S3 transfers](snapshot-encryption.md#encrypted-oci-and-s3-transfers).

## Commands

From the checkout use `node bin/tinydock.mjs snapshot` in place of
`tinydock snapshot`. Image lookup checks `--dist DIR`, then `TD_DIST`, then
the package's local build and finally the cached release for the installed
version. An explicit path must point to a complete matching distribution.
See [the guest examples](../tools/snapshot-probe.md) for bootstrap and
PostgreSQL setup.

```sh
tinydock snapshot save ./ready --docker --title "Docker fixture"
tinydock snapshot inspect ./ready
tinydock snapshot verify ./ready
tinydock snapshot copy ./ready ./another
tinydock snapshot copy ./ready "oci-layout://$PWD/layout"
tinydock snapshot copy "oci-layout://$PWD/layout" ./from-layout
tinydock snapshot restore ./from-layout
```

All local destinations must be new directories with an existing parent.
Native paths also accept file URLs. A layout is a single-snapshot directory,
not a runnable Docker image. Convert it back to a native directory to restore.
Inspection reads metadata only and reports local compatibility separately.
Copy, inspection and verification work even if the emulator is absent.

Use `snapshot verify REF` to stream both format 3 payloads and check their
sizes and SHA-256 digests against the index. It accepts a native directory,
OCI layout, cached digest or a pinned OCI or S3 reference. Remote
verification downloads all payloads without caching them. The reported byte
count covers compressed payloads only. This check does not deserialize guest
state, confirm runtime compatibility or authenticate the publisher.

The old format 2 remains directly restorable. To distribute a trusted old
snapshot, convert it once with the original Node version and distribution.
Migration reconstructs the RAM in memory and needs additional host memory.
It leaves the original alone.

```sh
tinydock snapshot migrate ./old-pg ./pg
tinydock snapshot restore ./pg -p 5432:25432
```

## Private registry pilot

Use a repository that accepts custom OCI artifacts and direct blob requests.
Set `TINYDOCK_REGISTRY_HOST` to the exact host (including port when present)
and supply a short-lived repository bearer token in `TINYDOCK_REGISTRY_TOKEN`
through your secret manager. The two variables must match the target for
authentication. The client does not perform login challenges, use Docker
credentials or follow redirects. HTTPS is required except for disposable
`localhost:PORT` or `127.0.0.1:PORT` registries, which use anonymous HTTP.

```sh
tinydock snapshot push ./pg oci://registry.example.org/team/pg:17
tinydock snapshot inspect oci://registry.example.org/team/pg:17
# DIGEST is the trusted manifest revision including sha256: from the publisher.
tinydock snapshot pull "oci://registry.example.org/team/pg@$DIGEST"
tinydock snapshot restore "$DIGEST" -p 5432:25432
```

Push publishes to the requested tag, potentially moving it. Its JSON result
contains the snapshot ID, source revision and destination revision. Use the
destination revision for pull. Tags are accepted only for inspection and
publication. A pull checks compatibility before downloading guest memory.
Only an explicit restore boots code. Cache entries live under
`~/.cache/tinydock/snapshots/<manifest hex>` with private directory permissions.
Repeat pulls verify the local entry offline. Restoring by digest checks the
saved manifest against the pin and verifies the payloads locally. Use
`snapshot copy "$DIGEST" ./offline` to create a standalone native snapshot.

Transfers stage in a sibling temporary directory and publish by rename.
After a failure, retry the same command. OCI uploads skip existing blobs. Failed
downloads restart from scratch. Forced termination can leave private
`.partial-*` directories. Remove abandoned partial directories after confirming
no transfer is using them. There is no automatic eviction, signature
verification or arbitrary plugin loading.

## S3-compatible storage

Use an existing private bucket. Set `TINYDOCK_S3_ACCESS_KEY_ID` and
`TINYDOCK_S3_SECRET_ACCESS_KEY` through your secret manager. For temporary
credentials also set `TINYDOCK_S3_SESSION_TOKEN`. Grant GetObject for reads
and PutObject for publication under the chosen prefix. The adapter only uses
these explicit credentials and does not read AWS profiles or instance metadata.

```sh
export TINYDOCK_S3_REGION=us-east-1
# For an alternative provider, set TINYDOCK_S3_ENDPOINT to its HTTPS origin.
tinydock snapshot push ./pg s3://my-private-bucket/fixtures/pg
tinydock snapshot inspect s3://my-private-bucket/fixtures/pg
# Use the trusted publisher's revision field, including sha256:.
tinydock snapshot verify "s3://my-private-bucket/fixtures/pg@$DIGEST"
tinydock snapshot pull "s3://my-private-bucket/fixtures/pg@$DIGEST"
tinydock snapshot restore "$DIGEST" -p 5432:25432
```

The client signs path-style GET, HEAD and PUT requests with
[AWS Signature Version 4](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html).
The default endpoint is `https://s3.REGION.amazonaws.com` and the default
region is `us-east-1`. Set the bucket's actual region. Redirects are disabled.
HTTP is limited to localhost and 127.0.0.1 for testing with disposable keys.
Use prefix segments containing letters, digits, dots, underscores or hyphens.

Each native push streams both payloads again as single PUTs under `blobs/<hex>`,
then writes the native index to `indexes/<hex>.json` and finally updates
`manifest.json` for inspection. The revision is the SHA-256 of the native
index. Updating the prefix leaves earlier pins usable while their objects
remain. Retain all referenced blobs when applying storage lifecycle rules.
A pull verifies the index against the pin and reuses the same offline cache
as OCI. No OCI envelope is stored in S3.

## Direct restore from local packs

Experimental. Keep related snapshots within one trust boundary. Shared
packs can contain secrets from earlier snapshots, including data absent
from the current guest. Treat every pack as immutable. Overwriting a
hard-linked pack changes every snapshot that uses it.

Start with a trusted format 3 directory or a cached revision. The pack
destination must be a new local directory. Keep the **revision** printed
by each pack command. It pins the reference table and differs from the
logical snapshot ID and the native remote revision. In the example, set
`PACK_DIGEST` to the complete `sha256:...` revision from the first command.

```sh
tinydock snapshot pack ./pg ./pg-packed
tinydock snapshot verify ./pg-packed --pack-digest "$PACK_DIGEST"
tinydock snapshot restore ./pg-packed --pack-digest "$PACK_DIGEST" -p 5432:25432
```

To share existing packs with a second capture, keep both destinations on
a filesystem that supports hard links. Save the new revision for restoring
the second guest.

```sh
tinydock snapshot pack ./pg-next ./pg-next-packed \
  --base ./pg-packed --base-digest "$PACK_DIGEST"
```

Before publishing the new directory, `pack` checks each shared pack's digest
and decodes each distinct reused chunk to verify its length and hash.
You can then remove the base or native source. Verification reads the raw
streams and checks hashes offline.
Restore checks compatibility, loads RAM directly into the paused emulator
and verifies the full state and RAM before deserialization and resume.
The worker keeps up to eight compressed packs and eight decoded chunks
in addition to the serialized state and guest heap. It never writes a
temporary native snapshot. Standard push and pull still use format 3.
See [direct restore timings](snapshot-benchmarks.md#direct-restore-timings).

## Packed S3 transfers

Use the S3 credentials above and a private prefix. Publish only to a
destination trusted with **all data in the base and derived snapshots**.
The pack revision stays the same on S3. Share that digest through a
trusted channel. Packed pushes use `blobs/<hex>` for each pack and
check the reference table last under its own digest. The native
`manifest.json` stays unchanged, so `inspect` on the prefix continues
to describe the native snapshot, if present.

```sh
REMOTE=s3://my-private-bucket/fixtures/pg
tinydock snapshot push ./pg-packed "$REMOTE" --pack-digest "$PACK_DIGEST"
tinydock snapshot pull "$REMOTE@$PACK_DIGEST" --pack-dir ./received
tinydock snapshot verify ./received --pack-digest "$PACK_DIGEST"
tinydock snapshot restore ./received --pack-digest "$PACK_DIGEST" -p 5432:25432
```

Packed pushes automatically reuse matching objects at the same prefix.
The client verifies each local file, then sends a signed HEAD request.
It skips the PUT only if the remote length and tinydock SHA-256 metadata
match. This also applies to the reference table. Retry an interrupted push
with the same command. The JSON result counts uploaded `objects` and
`bytes` separately from `skippedObjects` and `skippedBytes`. A repeat
can send zero payload bytes while still issuing HEAD requests.

The remote metadata is a reuse hint. Pulls still check the downloaded
bytes against the pinned digests. To repair damaged objects with matching
metadata, append `--reupload` to a packed push to bypass HEAD and rewrite
all packs and the table. Older objects without metadata are rewritten
once. A 403 or 404 during HEAD falls back to PUT, allowing write-only
publishers to continue. Other HEAD errors stop the transfer. Give the
publisher GetObject permission for reuse.

For a later revision packed against the first, publish it with its own
digest. On the receiving side, reuse matching packs from the first pull.

```sh
tinydock snapshot push ./pg-next-packed "$REMOTE" --pack-digest "$NEXT_DIGEST"
tinydock snapshot pull "$REMOTE@$NEXT_DIGEST" --pack-dir ./received-next \
  --base ./received --base-digest "$PACK_DIGEST"
```

The pull checks local runtime compatibility before fetching payloads. It
verifies the table and pack hashes, hard-links reusable files and publishes
the new directory only after success. Both directories must be on the same
filesystem for reuse. The JSON result reports downloaded `bytes` and
`objects` separately from `sharedBytes`. Packed pulls always require a
new destination and stay outside the native cache. The base is optional.
Without it, the full transfer can exceed a native download.

## Snapshot cache

These commands work offline without a guest distribution or credentials.
They operate on the shared OCI and S3 cache under
`~/.cache/tinydock/snapshots`. Use the full `revision` from the listing.
Two revisions can share a logical snapshot `id`. Commands that read a
cached revision use the exact manifest bytes verified against its S3
digest or its pinned OCI descriptor.

```sh
tinydock snapshot cache ls
tinydock snapshot cache du
tinydock snapshot verify "$DIGEST"
tinydock snapshot cache rm "$DIGEST"
```

`ls` returns JSON with entries and totals. `du` returns only totals.
`bytes` counts file lengths and `diskBytes` counts allocated file blocks.
Directory overhead, incomplete transfers and unrelated paths are excluded.
Both commands check metadata and payload sizes. Entries that fail these
checks contribute to `issues`. Unsafe directories are excluded from byte
totals. Use `verify` to detect same-size payload corruption.

`rm` removes one local revision. It leaves remote objects, standalone
copies and other revisions intact. It refuses symlinks, unknown files
and directories without a manifest. Let active transfers and restores
finish before removing their entry. After removing a corrupt entry, pull
the original pinned reference again to recover it.

## Architecture

```text
SnapshotVM → Bochs or JSLinux adapter → native codec → native directory
                                                    ↕
                                           transfer coordinator
                                   filesystem  OCI layout  registry  S3
```

Capture and restore always use the local runtime and native codec. The
worker runs between callbacks, waits for an idle guest agent poll, and
refuses capture with outstanding jobs or shared image files. Capture ends
the VM. Ensure applications are idle before capture. External disks, mounts,
live sockets, and application-level consistency are outside this contract.

The transfer coordinator binds a reader or writer to one reference. A
reader resolves bounded index bytes and an immutable revision, then streams
blobs by descriptor. A writer accepts streams and publishes the index last.
The coordinator verifies byte counts and hashes and passes cancellation
signals. Optional existence checks avoid duplicate uploads. A backend owns
its credentials. Only the locally configured built-in adapters are selectable.

### Native format 3

- `manifest.json` is a bounded JSON index. It records the worker ABI, codec,
  host platform, architecture, exact Node version, guest distribution digest,
  emulator fingerprints, Docker mode, guest IP, heap length and configured
  memory when known. A title is optional.
- `state` is the Zstandard-compressed V8 serialization of runtime metadata,
  timers, agent continuation and JavaScript filesystem buffers. The reader
  bounds compressed and decoded sizes and checks both digests before V8
  deserialization. The state schema is validated before it is applied.
- `memory` stores ordered 4 MiB RAM blocks. Each independently compressed
  Zstandard frame has a four-byte little-endian length prefix. The final
  block may be shorter. The reader verifies the packed and raw RAM hashes
  before scheduling the restored callbacks.

New captures use `v8-zstd-v2`. The RAM checksum is SHA-256 over the
concatenation of the raw 32-byte SHA-256 digests of the ordered 4 MiB
blocks. The final block is hashed without padding. Each block contributes
once per occurrence, including repeated all-zero blocks. Native and
packed readers compute the same result regardless of pack chunk sizes.
The checksum of the compressed memory blob still covers every stored byte.

The logical ID includes the tag `sha256-blocks-4MiB` after the two hashes
for this codec. Existing `v8-zstd-v1` captures retain their original
whole-stream SHA-256 and untagged IDs. They remain readable. Older
Tinydock builds reject the new codec. Upgrade readers before publishing
new captures, and capture again to get the block verification speedup.
Copying or packing an existing snapshot preserves its codec and ID.

Three identities serve different purposes. The logical ID hashes an ordered
tuple of runtime compatibility, VM mode, IP, heap length and uncompressed
state and RAM hashes. It survives compression changes and relabeling of the
same underlying bytes. V8 serialization is runtime-specific. Semantically
equivalent independent captures can still differ. Blob digests cover exact
stored bytes. The backend revision identifies the exact native JSON index
or OCI envelope. Changing annotations can change a revision without changing
the logical ID.

### OCI adapter

The adapter uses the [OCI image manifest](https://github.com/opencontainers/image-spec/blob/v1.1.1/manifest.md)
with artifact type `application/vnd.tinydock.snapshot.v1`. Its config is
the native index verbatim. Two ordered layer descriptors reference the
unchanged state and memory blobs. The adapter rejects disagreement with
the native index. Manifest annotations expose the title, emulator, guest,
logical ID and configured memory when available. They never select binaries.
The local [image layout](https://github.com/opencontainers/image-spec/blob/v1.1.1/image-layout.md)
and [registry](https://github.com/opencontainers/distribution-spec/blob/v1.1.1/spec.md)
use the same envelope. Storage never includes the host emulator executable.

## Measurements and checks

One PostgreSQL 17.12 fixture shrank from 510,969,619 bytes to 383,710,920
payload bytes after migration. The old 423 RAM blocks had only 28,665 bytes
of duplicate compressed data. Two payloads keep request counts low. See the
[deduplication and stability measurements](snapshot-benchmarks.md) for
comparisons across independent captures and the cost of smaller chunks.

On Linux with Node 26.15.0, cached restores of the migrated fixture reached
the first successful host SQL query in 5.55 and 5.60 seconds with the registry
stopped. The test cache used memory-backed temporary storage. These are sample
measurements, not guarantees. A separate network-isolated Node container
restored the OCI layout round trip and read the seeded row.

Run `npm test` for the unit suite. The manual GitHub Actions test workflow
also runs the cross-process probes and `tools/snapshot-integration.mjs PORT`
against a disposable local registry.

After building the guest, run the signed S3 tests from the checkout with
Docker, OpenSSL and a curl build with `--aws-sigv4` support. The manual
workflow runs both tests with pinned container images.

```sh
bash tools/garage-test.sh  # Garage v2.6.0
bash tools/rustfs-test.sh  # RustFS 1.0.7
```

Each script starts a server on a random loopback port, provisions a bucket
and temporary credentials, and checks that an incorrect signing key gets
HTTP 403. It verifies an older pin after a second push, restores without
credentials and rejects cache corruption. The container and its data are
removed on exit.
