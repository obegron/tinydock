#!/bin/sh
# What usual file operations do in a folder of $1, one line each. smoke.mjs compares the
# shared folder with a disk. Not possible in the shared folder: hard links and pipes.
cd "$1" || exit 1; rm -rf ops; mkdir ops; cd ops || exit 1
t() { n=$1; shift; r=$( ( eval "$*" ) 2>&1 | sed "s|$0: ||" | tr '\n' ' ' ); echo "$n: $r"; }
seq 1000 1061 > a
t shorter 'seq 10 > a; wc -c < a; md5sum < a'
t empty ': > a; wc -c < a'
t append 'echo one > b; echo two >> b; echo three >> b; cat b'
t cpover 'seq 1000 > c; seq 5 > d; cp d c; cmp c d && echo same'
t sed 'seq 100 > e; sed -i /5/d e; wc -c < e'
t notrunc 'seq 100 > f; printf XX | dd of=f conv=notrunc bs=1 seek=3 2>/dev/null; md5sum < f'
t mvover 'echo new > g1; seq 50 > g2; mv g1 g2; cat g2; ls g1'
t symlink 'ln -s b l; cat l; readlink l; echo via > l; cat b'
t grow 'echo x > i; truncate -s 100 i; wc -c < i; md5sum < i'
t noclobber 'set -C; echo a > a2; echo b > a2; cat a2'
t mode 'echo "echo ran" > r.sh; chmod 755 r.sh; ./r.sh; stat -c %a r.sh; chmod 640 r.sh; stat -c %a r.sh'
t umask 'umask 077; echo s > s1; mkdir s2; stat -c %a s1 s2'
t readonly 'umask 222; echo data > ro; cat ro; stat -c %a ro'
t rochmod 'exec 5> k; chmod 444 k; echo late >&5; exec 5>&-; cat k'
t unlinked 'echo u > u; exec 6<> u; rm u; echo more >&6; ls u; exec 6>&-; ls -A | grep -c hidden'
t renamed 'exec 7> v; mv v v2; echo after >&7; exec 7>&-; cat v2'
t big 'dd if=/dev/zero bs=1M count=6 2>/dev/null | tr "\0" "q" > z; md5sum < z; seq 3 > z; wc -c < z'
t names 'echo n > "a b%c&d=e+f#ü"; ls | grep "a b"; cat a\ b*'
t mtime 'echo m > m; touch -d "2020-01-02 03:04:05" m; stat -c %Y m; cp -p m m2; stat -c %Y m2'
t rmdir 'mkdir -p q/w/e; rmdir q; rm -r q; ls q'
t mvdir 'mkdir n1; echo 1 > n1/f; mv n1 n2; cat n2/f'
t flock 'flock -n f echo locked'
t tar 'mkdir T; seq 9 > T/x; ln -s x T/y; tar cf - T | (mkdir U; tar xf - -C U); ls -l U/T | wc -l; cat U/T/y | wc -c'
t readdir 'mkdir many; i=0; while [ $i -lt 300 ]; do : > many/f$i; i=$((i+1)); done; ls many | wc -l; rm many/f1*; ls many | wc -l'
cd .. && rm -rf ops
