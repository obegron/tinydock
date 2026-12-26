# Encrypted snapshot exports

Experimental, available since v0.3.0. Use only disposable test guests.
See the [internal security review](snapshot-security-review.md) for scope
and limitations. This format has not had an external security audit.

## Export and recover a snapshot

Choose a private directory for keys outside your repository, snapshots and
backup destination. Generate a key once. Back it up separately. Anyone with
the key can read snapshots and create replacements. Losing the key makes
the exports unrecoverable.

```sh
mkdir -p -m 700 "$HOME/.tinydock/keys"
key="$HOME/.tinydock/keys/test-guest.key"
tinydock snapshot keygen "$key"
tinydock snapshot encrypt ./ready ./sealed --key-file "$key"
```

Record the returned `revision` separately. It identifies this encrypted
export. Copy the three files in `./sealed` together. Keep the key and any
plaintext copies out of that directory.

Set `SEALED_DIGEST` to the full `sha256:…` revision obtained through
a trusted channel. Decrypt into a new private directory.

```sh
tinydock snapshot decrypt ./sealed ./recovered --key-file "$key" --digest "$SEALED_DIGEST"
tinydock snapshot verify ./recovered
```

Decryption authenticates the manifest and each record, checks the original
blob digests and sizes, and publishes the recovered directory when complete.
It never boots the VM. The returned revision is the native manifest digest.
Omitting `--digest` allows any valid export made using this key, including
an older one. There is no built-in record of the latest revision.

The Node.js API uses the same files and accepts an optional `signal` for
encryption and decryption.

```js
import { generateKey, encrypt, decrypt } from "tinydock/snapshot";

const keyFile = process.env.HOME + "/.tinydock/keys/another-guest.key";
await generateKey(keyFile);
const sealed = await encrypt("./ready", "./backup", { keyFile });
await decrypt(sealed.path, "./recovered-copy", { keyFile, digest: sealed.revision });
```

## Rotate the key for a local export

Generate a different key outside the repository and back it up separately.
Use the original export's trusted revision as the optional `--digest` pin.

```sh
next="$HOME/.tinydock/keys/test-guest-next.key"
tinydock snapshot keygen "$next"
tinydock snapshot rekey ./sealed ./rotated --key-file "$key" --new-key-file "$next" --digest "$SEALED_DIGEST"
```

The Node.js API accepts the same two key files and an optional abort signal.

```js
import { rekey } from "tinydock/snapshot";

const keys = process.env.HOME + "/.tinydock/keys";
const rotated = await rekey("./sealed", "./rotated", {
  keyFile: keys + "/test-guest.key",
  newKeyFile: keys + "/test-guest-next.key",
  digest: process.env.SEALED_DIGEST,
});
console.log(rotated.revision);
```

Rotation authenticates each record and re-encrypts it in memory without
writing a plaintext snapshot to disk. It requires a new destination and
leaves the original export intact. Save the new revision in a trusted
location and test recovery with the new key before retiring the old one.
Anyone holding the old key can still read old copies, including remote
backups. This command only rotates local exports.

## Encrypted OCI and S3 transfers

Use the key from the offline example. Configure a [private OCI
registry](oci-snapshots.md#private-registry-pilot) or
[S3-compatible store](oci-snapshots.md#s3-compatible-storage). Both commands
contact the storage service. Neither requires a VM image or starts the guest.

```sh
tinydock snapshot push-encrypted ./ready oci://registry.example.org/team/fixture:sealed --key-file "$key"
# Set OCI_PIN to the full revision returned by the command above.
tinydock snapshot pull-encrypted "oci://registry.example.org/team/fixture@$OCI_PIN" ./from-oci --key-file "$key"

tinydock snapshot push-encrypted ./ready s3://my-private-bucket/fixtures/demo --key-file "$key"
# Set S3_PIN to the full revision returned by this S3 push.
tinydock snapshot pull-encrypted "s3://my-private-bucket/fixtures/demo@$S3_PIN" ./from-s3 --key-file "$key"
```

Push takes a native snapshot, cached revision or alias, encrypts it locally
and returns a remote `revision`. Each push generates a new revision. Record
it separately and pass it to the recipient through a trusted channel. It
differs from both the offline encrypted digest and the native snapshot ID.
Keep the key separate from the remote store.

Pull requires the pinned remote reference and a new local directory.
It verifies the encrypted manifest with the key before downloading the
larger payloads. It checks ciphertext digests, authentication tags and
original payload digests before publishing the **plaintext** directory.
It leaves the native cache alone. The result includes `source` (remote
pin), `revision` (native manifest digest) and `path`. Restore separately
with a compatible VM image.

```js
import { pushEncrypted, pullEncrypted } from "tinydock/snapshot";

const keyFile = process.env.HOME + "/.tinydock/keys/test-guest.key";
const target = "s3://my-private-bucket/fixtures/demo";
const { revision } = await pushEncrypted("./ready", target, { keyFile });
await pullEncrypted(target + "@" + revision, "./local-copy", { keyFile });
```

Both functions accept `signal`. Pass `AbortSignal.timeout(300_000)` for a
five-minute deadline. Push requires temporary space for one encrypted copy.
Pull buffers the encrypted manifest and reassembles one record at a time
from network chunks. It writes authenticated plaintext into a private
directory beside the destination, then renames it after all checks pass.
Allow disk space for the recovered snapshot alone during pull.
Normal cancellation and errors clean up local staging. An interrupted
push can leave unreferenced ciphertext blobs in storage.

The public transport index identifies TDSEAL01 and lists ciphertext roles,
sizes and SHA-256 digests. OCI uses a distinct encrypted artifact type with
three layers and omits the native guest annotations. A push can move the
specified tag. S3 writes content-addressed blobs and an immutable index,
leaving the native `manifest.json` unchanged. Repository names, tags and
prefixes are visible. Choose names that reveal no sensitive details.

## Boundaries

- The input can be a native format 3 directory, cached revision or alias
  to either. Local export and recovery need no network access or VM image.
  Packed inputs and direct encrypted restores are unsupported.
  Normal save, copy, pack and push commands still use plaintext.
- Exporting leaves the original files untouched. Decryption creates plaintext.
  Use trusted local paths and private parent directories. Normal failures and
  cancellation clean up staging files. An abrupt crash can leave private
  `.partial-*` directories containing plaintext.
- The encrypted files hide titles, snapshot IDs and guest bytes. Their sizes,
  timestamps and directory names remain visible. Fresh randomness prevents
  reuse of identical encrypted records across exports. Shared packs can retain
  unrelated data, so they require a separate design.
- Encryption does not establish who created a snapshot. Restore only trusted
  snapshots. Neither encryption nor decryption loads guest state into V8.
  Normal compatibility checks still apply at restore time.

## Experimental TDSEAL01 format

The key file holds 32 random bytes. It is not a password. The generator
uses exclusive creation and requests mode 0600. Keep imported keys private
as well. Use `chmod 600` on POSIX or restrict access to your account with
filesystem permissions. Tinydock does not enforce imported key permissions.
The output directory is
private. Use a new directory for every export.

`manifest.enc` begins with the ASCII bytes `TDSEAL01` and 32 random salt
bytes. This 40-byte header is followed by one authenticated record holding
the exact native manifest (at most 65,536 bytes). The raw key, salt and
ASCII context `tinydock/snapshot/TDSEAL01/aes-256-gcm` are inputs to
[HKDF-SHA-256](https://www.rfc-editor.org/rfc/rfc5869#section-2), producing
one 32-byte key per export.

Each record uses [AES-256-GCM](https://www.rfc-editor.org/rfc/rfc5116#section-5.2)
and stores ciphertext followed by its 16-byte tag. The nonce contains a
32-bit role and a 64-bit zero-based record index. Associated data consists
of the header, nonce and 32-bit plaintext length. Integers are unsigned
and big-endian. The manifest uses role 0, index 0. Files `state.enc` and
`memory.enc` use roles 1 and 2, respectively. Their plaintext is the
original compressed payload split into 1 MiB records with a potentially
shorter final record. The authenticated manifest fixes the exact sizes.
The encrypted revision is SHA-256 over the entire `manifest.enc` file.
