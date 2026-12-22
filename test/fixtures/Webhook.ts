// A stand-in for a Discord webhook, on the machine whose alerts it takes: a Perl script (Debian and Proxmox VE
// have Perl) that records each request it gets.
import type * as Effect from "effect/Effect";

export const hooks = "/tmp/webhook-requests";
/** Its URL, from the machine itself or, at `address`, from others. */
export const webhookAt = (address: string) => `http://${address}:8099/api/webhooks/1/test-token`;
export const webhook = webhookAt("127.0.0.1");

/** Answers 204 to every request and appends `<path> <body>` to `hooks`, one line each. */
export const fakeWebhook = `use IO::Socket::INET;
my $server = IO::Socket::INET->new(LocalAddr => "0.0.0.0:8099", Listen => 5, ReuseAddr => 1) or die $!;
while (my $client = $server->accept) {
  my ($path, $length) = ("", 0);
  while (my $line = <$client>) {
    $path = $1 if $line =~ m{^POST (\\S+)};
    $length = $1 if $line =~ /^Content-Length: (\\d+)/i;
    last if $line eq "\\r\\n";
  }
  read($client, my $body, $length);
  open(my $log, ">>", "${hooks}") or die $!;
  print $log "$path $body\\n";
  close $log;
  print $client "HTTP/1.1 204 No Content\\r\\nConnection: close\\r\\n\\r\\n";
  close $client;
}
`;

/** Starts the stand-in on `host` over `ssh`, in the background, and returns once it listens. */
export const start = <E>(run: (script: string) => Effect.Effect<string, E>) =>
  run(
    `cat > /root/webhook.pl <<'PERL'\n${fakeWebhook}PERL\nnohup perl /root/webhook.pl >/dev/null 2>&1 &\nfor i in $(seq 50); do (exec 3<>/dev/tcp/127.0.0.1/8099) 2>/dev/null && exit 0; sleep 0.2; done; exit 1`,
  );

/**
 * Lifts the condition that keeps smartd off in a virtual machine or container, as every stage is one: a runtime
 * drop-in (/run), which a real machine never has.
 */
export const smartdInStage =
  "mkdir -p /run/systemd/system/smartmontools.service.d && printf '[Unit]\\nConditionVirtualization=\\n' > /run/systemd/system/smartmontools.service.d/stage.conf && systemctl daemon-reload";
