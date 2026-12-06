# Technitium loses a NOTIFY to a node replaced at the same address

R8 of [the workaround audit](2026-12-05-workaround-audit.md), reproduced and explained, 2026-12-06. Technitium 15.6.2
(tag `v15.6.2`, 0dd592a), the version the lab runs.

## Summary

The Technitium cluster test fails in its "rebuilt from nothing" step: the rebuilt ns1 keeps answering
`www.app.test.invalid` with the value from before the deploy (`192.0.2.11`, or `.11` and `.12`), while the primary ns2
serves `.12`. The cause is in Technitium, not in the provider or in the join:

1. A change to a zone arms a NOTIFY to each secondary, sent 5 s later (`ApexZone.cs:102`, `NOTIFY_TIMER_INTERVAL`).
2. The test removes the old ns1 container about a second after a deploy that changed the zone, so that NOTIFY goes to
   an address whose server is gone and gets no answer. Technitium resends **the same datagram** 10 s later
   (`NOTIFY_TIMEOUT`, up to 3 tries). It was built when the NOTIFY started, so it carries that moment's SOA serial
   (`ApexZone.cs:414`).
3. Meanwhile the rebuilt ns1 starts at the same address, joins and transfers the zone. The deploy then writes the zone
   on ns2.
4. The NOTIFY for those writes is due 5 s later, but the first one is still waiting for its resend. Technitium skips a
   NOTIFY to a host it is already notifying for that zone, and doesn't send it later (`ApexZone.cs:397-401`,
   `already notifying the name server in another thread`).
5. The resend reaches the rebuilt ns1 with the old serial, which isn't newer than what it holds, so ns1 answers NoError
   and does nothing (`DnsServer.cs:3028-3036`). The primary logs `successfully notified`.
6. ns1 now holds an older serial with `syncFailed: false`, and nothing refreshes it until the zone's SOA refresh: 900 s
   for a new primary zone (`PrimaryZone.cs:97`).

The audit's suspect ("a node that just joined misses a change made within ~150 ms") is close but wrong: a write right
after a join replicates fine. Losing a change takes a NOTIFY still in flight to the node's address, from before the node
was replaced.

## Evidence

**Frequency.** The cluster test alone passed 13 of 13 runs, including 12 with four copies at once. In the full
`bun run test` it failed 2 of 4 runs, then once more in each of two instrumented runs. Every failure was at the rebuilt
step (`error: ns1 answers www.app.test.invalid with [192.0.2.11]`).

**Technitium's logs** (UTC, copied out of the containers every second), first failure. `ns2` is the primary, `ns1-3` the
rebuilt node:

```text
05:16:56 ns2    Record was deleted from Primary zone 'app.test.invalid'        <- arms the NOTIFY due 05:17:01
05:16:59 ns2    Secondary node 'ns1.c.test.invalid (172.22.0.2)' joined       <- the old ns1 rejoins; the test then removes it
05:17:01 ns1-3  Logging started.                                              <- rebuilt ns1, same address 172.22.0.2
05:17:02 ns2    Secondary node 'ns1...' was deleted from the Cluster / ... joined the Cluster
05:17:02 ns1-3  successfully refreshed 'app.test.invalid' Secondary zone       <- has www = .11
05:17:02 ns2    New record was added ... 192.0.2.12 / Record was deleted ...   <- NOTIFY for these due ~05:17:07: skipped
05:17:11 ns2    successfully notified name server '172.22.0.2' for zone: app.test.invalid   <- 05:17:01 + 10 s
05:17:11 ns1-3  received a NOTIFY request for secondary zone: app.test.invalid
             (no "started zone refresh" for app.test.invalid afterwards, through the end of the test at ~05:18:02)
```

The second failure has the same shape: a change at 05:20:05, a NOTIFY at 05:20:10 while the old ns1 was being removed,
`successfully notified` at 05:20:20, and no refresh on the rebuilt node.

**Serials at the failure** (the test was temporarily instrumented to dump `zones/list` from both nodes): rebuilt ns1 at
serial 14 with `www = .11` and `syncFailed: false`; primary ns2 at serial 16 with `www = .12`. On a second run, a
`zones/resync` on ns1 at that point brought it to 16 at once. A resync returns early when a refresh is already
pending, the same check a NOTIFY's refresh goes through (`SecondaryZone.cs:837-857`). So ns1 wasn't stuck.

**Observed and inferred.** Observed: the times above, the serials, and that a resync repairs the node. Inferred, not
captured on the wire: the serial the resent NOTIFY carried. It follows from the source, where the datagram is built
once and resent as is (`ApexZone.cs:414`) and a NOTIFY is dropped without a log line when its serial isn't newer
(`DnsServer.cs:3028-3036`). It also follows from the resync: a NOTIFY with the newer serial would have started a
refresh, and nothing was blocking one.

**Without the provider.** The script below, two `technitium/dns-server:15.6.2` containers driven through the HTTP
API, run as `repro.sh <dir> 0`:

```text
[ 0.08s] ns1 sets www to .11 (serial 7); its NOTIFY to ns2 is due in 5 s
[ 2.90s] ns2 removed
[ 8.17s] a new ns2 answers at the same address
[ 8.77s] new ns2 joined
[ 9.14s] new ns2 has app at serial 11, www ["192.0.2.11"]
[ 9.21s] ns1 sets www to .12 (serial 12)
[57.13s] result=stale: ns1 serial 12 www ["192.0.2.12"]; ns2 serial 11 www ["192.0.2.11"]
[62.20s] after zones/resync on ns2: serial 12 www ["192.0.2.12"]
```

Technitium's log of that run (UTC):

```text
07:43:20 ns1  New record was added to Primary zone 'app.test.invalid' ... 192.0.2.11   <- NOTIFY due 07:43:25
07:43:26 ns2' Logging started.                                                        <- the new ns2; nothing answered at 07:43:25
07:43:29 ns2' successfully refreshed 'app.test.invalid' Secondary zone
07:43:30 ns1  New record was added to Primary zone 'app.test.invalid' ... 192.0.2.12   <- NOTIFY due 07:43:35: skipped
07:43:35 ns1  successfully notified name server '10.253.91.11' for zone: app.test.invalid  <- 07:43:25 + 10 s
07:43:35 ns2' received a NOTIFY request for secondary zone: app.test.invalid
07:44:18 ns2' started zone refresh for Secondary zone: app.test.invalid                <- the script's zones/resync
```

In this reproduction and in the test, a change was lost when all of these held:

1. Nothing answers the first NOTIFY: the old server is gone and the new one isn't serving DNS yet.
2. The new server transfers the zone before the resend, 10 s after the first NOTIFY.
3. A further write lands after that transfer, and its NOTIFY falls due (write + 5 s) before the resend is answered.

The script's timings vary with how long `docker rm` and the new container's start take. It went stale in 2 of 4 tries
with `0`; with `1` and `2` the new ns2 either missed condition 1 (it answered the first NOTIFY) or condition 2, and
converged. Any NOTIFY still in flight blocks the next one to that host the same way, whatever keeps it pending;
these conditions are the case the test and the script hit. With no replaced node, a write 0.05 s to 0.2 s after a join (during or right after the new node's first
transfer) converged 18 of 18 times.

## Why the provider can't fix it

The NOTIFY that blocks the others was armed by a change made before the node was replaced. Nothing the provider sends
can cancel it. The API doesn't show a NOTIFY in flight: `notifyFailed` is set only after all three tries fail, and the
primary's log (`/api/logs/download`) records only the end of one. No order
of the join's calls avoids it either. A readiness barrier after the join (the node serves every cluster zone at the
primary's serial) passes, because the node does hold the primary's serial at that moment. The writes come after the
barrier, and their NOTIFY is the one that gets skipped.

## Who is exposed

Every Technitium zone with secondaries, not only clusters: a NOTIFY to a secondary that doesn't answer blocks later
NOTIFYs of that zone to it for up to about 35 s (5 s, then three 10 s tries). If the secondary comes back at the same
address in that time and transfers the zone, then misses another change, it serves the old data for up to the SOA
refresh (900 s), reporting no sync failure.

In the lab, rebuilding a DNS guest takes minutes, so the old NOTIFY has given up by then. A NOTIFY that gave up is
retried later, built again with the current serial. A restart within ~35 s of a change can hit it: a restarted node
refreshes its secondary zones on load, but a change in the seconds after that can still be lost. The test hits it
because it replaces a node about a second after a deploy that changed the zone.

**After replacing or restarting a node, check it once:** compare its serial of each cluster zone with the primary's
(`zones/list`, `soaSerial`), or resync its zones once (`zones/resync` for each zone, on that node). Until then it may
serve old records for up to 15 minutes while reporting itself in sync.

## Decision

The owner picked the test wait (2026-12-06), and no upstream report. In the rebuilt step,
`test/providers/Technitium/Cluster.test.ts` waits 10 s before `nodes.remove(returned)`: Technitium's 5 s NOTIFY delay
plus an answer from a node that is still up. It is a timing workaround for the Technitium bug: it gives the first
NOTIFY time to complete while the old node is still up, and production keeps the bug (see "Who is exposed"). It can
expire before a NOTIFY that is late, for instance on a loaded machine. Before it was committed, the cluster test
passed in 6 of 6 full `bun run test` runs with it.

Drop the wait when, on a pinned Technitium, the script below converges in a run whose log shows the interleaving above:
the first NOTIFY unanswered, and the second write's NOTIFY due before the resend. A converged run without it proves
nothing, since 15.6.2 converges then too. The fix would be in `ApexZone.NotifyNameServerAsync`: when a NOTIFY to a
host ends and the zone's serial changed since its datagram was built, notify that host again. Building each try's
datagram with the current SOA isn't enough: a write after the last try goes out is still lost.

Not taken:

- **Waiting for the primary's `successfully notified name server '<address>' for zone: ...` log line**
  (`/api/logs/download`) instead of a time. It doesn't work as is: the line has no serial, so an earlier NOTIFY can
  match it, and in one saved run the primary logged no such line for the old node between its rejoin and its
  replacement, so the wait would have run out.
- **Provider: `zones/resync` of every cluster zone on each secondary after the settings resources write.** Each call
  asks for a full transfer of the zone, and Technitium ignores it while a refresh is already pending
  (`SecondaryZone.cs:849-857`). It would repair a stale node in production too, unless a refresh is already pending
  then, at the cost of a transfer of every zone on every node on every deploy, to cover a race that needs a node
  replaced within seconds. (`admin/cluster/secondary/resync` doesn't do it: it resyncs the configuration, which for
  zones carries only DNSSEC keys; `ClusterManager.cs:1623`, `DnsWebService.cs:713`.)
- **Shorter SOA refresh on the cluster's zones.** It bounds the staleness, but the server's minimum refresh defaults
  to 300 s (`AuthZoneManager.cs:61`, `MinSoaRefresh`, a setting), so it doesn't help the test unless that is lowered
  too.

## Reproduction script

Needs Docker, `curl` and `jq`. Run `repro.sh <out-dir> 0`, a few times: a stale result needs the three conditions
above. Container logs land in `<out-dir>`.

```bash
#!/bin/bash
# repro.sh <outdir> [rebuild_after_seconds]
set -u
out=$1; rebuild_after=${2:-0}
mkdir -p "$out"
image=docker.io/technitium/dns-server:15.6.2
pass=reprotest
tag=technitium-notify-repro-$$
net=$tag
subnet=10.253.$((RANDOM % 200 + 20)).0/24
prefix=${subnet%.0/24}
a=$prefix.10; b=$prefix.11
cleanup() { docker rm -f $(docker ps -aq --filter "name=$tag") >/dev/null 2>&1; docker network rm "$net" >/dev/null 2>&1; }
trap cleanup EXIT
docker network create --internal --subnet "$subnet" "$net" >/dev/null || exit 1

api() { local ip=$1 token=$2 ep=$3; shift 3; curl -sk --max-time 130 -H "Authorization: Bearer $token" "https://$ip:53443/api/$ep" "$@"; }
login() { curl -sk --max-time 5 "https://$1:53443/api/user/login" --data-urlencode user=admin --data-urlencode "pass=$pass" | jq -r '.token // empty'; }
ok() { jq -e '.status=="ok"' >/dev/null || { echo "FAILED: $1" >&2; exit 1; }; }
serial() { api "$1" "$2" zones/list | jq -r '.response.zones[]? | select(.name=="app.test.invalid") | .soaSerial // empty'; }
www() { api "$1" "$2" zones/records/get --data-urlencode zone=app.test.invalid --data-urlencode domain=www.app.test.invalid | jq -c '[.response.records[]?.rData.ipAddress]'; }
start() { # start <name> <ip> <container suffix>
  docker run -d --name "$tag-$1-$3" --hostname $1 --network "$net" --ip $2 --dns-search . \
    -e DNS_SERVER_DOMAIN=$1 -e DNS_SERVER_ADMIN_PASSWORD=$pass \
    -e DNS_SERVER_WEB_SERVICE_ENABLE_HTTPS=true -e DNS_SERVER_WEB_SERVICE_USE_SELF_SIGNED_CERT=true $image >/dev/null
  until [ -n "$(login $2)" ]; do sleep 0.2; done
}
join() { # join <secondary ip> <token>
  api $1 $2 admin/cluster/initJoin --data-urlencode secondaryNodeIpAddresses=$1 --data-urlencode primaryNodeUrl=https://ns1.c.test.invalid:53443/ \
    --data-urlencode primaryNodeIpAddress=$a --data-urlencode ignoreCertificateErrors=true --data-urlencode primaryNodeUsername=admin \
    --data-urlencode "primaryNodePassword=$pass" | ok join
}
t0=$(date +%s.%N)
log() { echo "[$(awk "BEGIN{printf \"%5.2f\", $(date +%s.%N) - $t0}")s] $*" | tee -a "$out/run.log"; }

start ns1 $a 1; start ns2 $b 1
ta=$(login $a); tb=$(login $b)
api $a $ta admin/cluster/init --data-urlencode clusterDomain=c.test.invalid --data-urlencode primaryNodeIpAddresses=$a | ok init
api $a $ta zones/create --data-urlencode zone=app.test.invalid --data-urlencode type=Primary --data-urlencode catalog=cluster-catalog.c.test.invalid | ok zone
api $a $ta zones/records/add --data-urlencode zone=app.test.invalid --data-urlencode domain=www.app.test.invalid --data-urlencode type=A --data-urlencode ipAddress=192.0.2.10 | ok rec10
join $b $tb; tb=$(login $b)
until [ "$(serial $b $tb)" = "$(serial $a $ta)" ]; do sleep 0.2; done
sleep 12 # let the join's own NOTIFYs finish

t0=$(date +%s.%N)
api $a $ta zones/records/add --data-urlencode zone=app.test.invalid --data-urlencode domain=www.app.test.invalid --data-urlencode type=A --data-urlencode ipAddress=192.0.2.11 --data-urlencode overwrite=true | ok rec11
log "ns1 sets www to .11 (serial $(serial $a $ta)); its NOTIFY to ns2 is due in 5 s"
docker rm -f "$tag-ns2-1" >/dev/null
log "ns2 removed"
sleep "$rebuild_after"
start ns2 $b 2; tb=$(login $b)
log "a new ns2 answers at the same address"
id=$(api $a $ta admin/cluster/state | jq -r '.response.clusterNodes[] | select(.name=="ns2.c.test.invalid") | .id')
api $a $ta admin/cluster/primary/deleteSecondary --data-urlencode secondaryNodeId=$id | ok deleteSecondary
join $b $tb; tb=$(login $b)
log "new ns2 joined"
until [ -n "$(serial $b $tb)" ]; do sleep 0.05; done
log "new ns2 has app at serial $(serial $b $tb), www $(www $b $tb)"
api $a $ta zones/records/add --data-urlencode zone=app.test.invalid --data-urlencode domain=www.app.test.invalid --data-urlencode type=A --data-urlencode ipAddress=192.0.2.12 --data-urlencode overwrite=true | ok rec12
want=$(serial $a $ta)
log "ns1 sets www to .12 (serial $want)"
result=stale
for s in $(seq 1 90); do
  [ "$(serial $b $tb)" = "$want" ] && { result=converged; break; }
  sleep 0.5
done
log "result=$result: ns1 serial $want www $(www $a $ta); ns2 serial $(serial $b $tb) www $(www $b $tb)"
if [ $result = stale ]; then
  api $b $tb zones/resync --data-urlencode zone=app.test.invalid | ok resync
  sleep 5
  log "after zones/resync on ns2: serial $(serial $b $tb) www $(www $b $tb)"
fi
for c in "$tag-ns1-1" "$tag-ns2-2"; do mkdir -p "$out/$c"; docker cp -q "$c:/var/log/technitium/dns/." "$out/$c/"; done
```
