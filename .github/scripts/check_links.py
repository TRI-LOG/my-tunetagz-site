"""Fail if a page/script references a local file that doesn't exist."""
import os, re, sys
from urllib.parse import unquote

FILES = ["index.html", "order.html", "keychain-3d.html", "assets/js/cart.js"]
SKIP = re.compile(r"^(https?:|data:|#|mailto:|tel:|//|javascript:|\$\{|whatsapp|sms)", re.I)
bad = []
for f in FILES:
    s = open(f, encoding="utf-8").read()
    for m in re.findall(r"""(?:src|href|poster)=["']([^"']+)["']|["'`]((?:assets|backend|docs)/[^"'`?\s]+)["'`]""", s):
        u = next(x for x in m if x)
        if SKIP.match(u):
            continue
        p = unquote(u.split("?")[0].split("#")[0])
        if p and not os.path.exists(p):
            bad.append((f, u))
for f, u in sorted(set(bad)):
    print(f"MISSING in {f}: {u}")
sys.exit(1 if bad else 0)
