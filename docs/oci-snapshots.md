# Snapshot storage and OCI distribution

Experimental. Only use trusted, disposable RAM-only guests. Anyone with
snapshot access can read guest memory, application data, keys and passwords.
Restores reuse kernel identity, credentials and random state. Avoid concurrent
clones, production workloads and public registries. A digest verifies bytes.
Obtain the digest from a publisher you trust over a separate trusted channel.

## Commands

From the checkout use `node bin/tinydock.mjs snapshot` in place of
`tinydock snapshot`. Set `TD_DIST` to a complete matching distribution,
or use the default `./dist`. See [the guest examples](../tools/snapshot-probe.md)
for bootstrap and PostgreSQL setup.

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
OCI layout, cached digest or registry reference pinned by digest. Remote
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
After a failure, retry the same command. Uploads skip existing blobs. Failed
downloads restart from scratch. Forced termination can leave private
`.partial-*` directories. Remove abandoned partial directories after confirming
no transfer is using them. There is no automatic eviction, signature
verification, client-side encryption or arbitrary plugin loading.

## Architecture

```text
SnapshotVM → JSLinux adapter → native codec → native directory
                                                    ↕
                                           transfer coordinator
                                           ↙        ↓         ↘
                                      filesystem  OCI layout  registry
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
of duplicate compressed data. Two payloads keep request counts low. Revisit
grouped memory packs only after measuring reuse between different captures.

On Linux with Node 26.15.0, cached restores of the migrated fixture reached
the first successful host SQL query in 5.55 and 5.60 seconds with the registry
stopped. The test cache used memory-backed temporary storage. These are sample
measurements, not guarantees. A separate network-isolated Node container
restored the OCI layout round trip and read the seeded row.

Run `npm test` for the unit suite. The manual GitHub Actions test workflow
also runs the cross-process probes and `tools/snapshot-integration.mjs PORT`
against a disposable local registry. That script publishes a fresh test VM
and requires a registry reserved for tests.
