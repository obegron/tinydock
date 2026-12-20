# Independent TDSEAL01 reference (Python cryptography), per docs/snapshot-encryption.md.
import base64, json, struct, sys
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives import hashes
key = bytes(range(32)); salt = bytes(range(32, 64)); header = b"TDSEAL01" + salt
k = HKDF(hashes.SHA256(), 32, salt, b"tinydock/snapshot/TDSEAL01/aes-256-gcm").derive(key)
def rec(role, index, data, decrypt=False):
    nonce = struct.pack(">IQ", role, index)
    n = len(data) - (16 if decrypt else 0)
    aad = header + nonce + struct.pack(">I", n)
    g = AESGCM(k)
    return g.decrypt(nonce, data, aad) if decrypt else g.encrypt(nonce, data, aad)
mode, path = sys.argv[1], sys.argv[2]
if mode == "open":
    v = json.load(open(path)); env = base64.b64decode(v["manifest"])
    assert env[:40] == header
    sys.stdout.write(rec(0, 0, env[40:], True).decode())
else:
    manifest = sys.stdin.buffer.read()
    out = {"manifest": base64.b64encode(header + rec(0, 0, manifest)).decode(),
           "state": base64.b64encode(rec(1, 0, b"state")).decode(),
           "memory": base64.b64encode(rec(2, 0, b"memory")).decode()}
    json.dump(out, open(path, "w"), indent=2); open(path, "a").write("\n")
