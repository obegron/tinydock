// Runs in the VM before the first command, also in a VM image or snapshot from before.
import { offerCompose } from "./compose.mjs";

// BusyBox wget only tries ::1 when localhost has both, but a port that is published
// at 127.0.0.1 has no ::1. Without a file of its own, sed would run each time.
const localhost = `if [ ! -e /run/tinydock-hosts ]; then sed -i 's/^::1[[:space:]]*localhost$/::1 ip6-localhost/' /etc/hosts; : > /run/tinydock-hosts; fi`;

export const guestSetup = `${localhost}\n${offerCompose}`;
