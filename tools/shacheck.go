// Guest side of tools/sha-correctness.mjs. Build it static:
//
//	CGO_ENABLED=0 go build -trimpath -o out/shacheck tools/shacheck.go
//
// For each test length, print SHA-1, SHA-224 and SHA-256 of that prefix of
// DATA, hashed in one call and again in uneven chunks. Uneven chunks drive
// the partial-block buffering around the assembly block functions.
package main

import (
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"hash"
	"os"
	"strconv"
)

var chunks = []int{1, 3, 7, 13, 31, 55, 56, 57, 63, 64, 65, 127, 128, 129, 1000}

func digest(h hash.Hash, data []byte, chunked bool) string {
	if !chunked {
		h.Write(data)
	} else {
		for i, off := 0, 0; off < len(data); i++ {
			n := min(chunks[i%len(chunks)], len(data)-off)
			h.Write(data[off : off+n])
			off += n
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

func main() {
	data, err := os.ReadFile(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	for _, arg := range os.Args[2:] {
		n, err := strconv.Atoi(arg)
		if err != nil || n < 0 || n > len(data) {
			fmt.Fprintln(os.Stderr, "bad length", arg)
			os.Exit(2)
		}
		for _, chunked := range []bool{false, true} {
			fmt.Println(n, chunked,
				digest(sha1.New(), data[:n], chunked),
				digest(sha256.New224(), data[:n], chunked),
				digest(sha256.New(), data[:n], chunked))
		}
	}
}
