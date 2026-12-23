import * as Arr from "effect/Array";
import { quote } from "../lib/Ssh/SshClient.ts";
import * as Host from "../providers/Host/index.ts";

export interface MachineFirewallRuleProps {
  /** The machine, as SSH names it. */
  readonly host: string;
  /** What it is for, which finds it: a word, the only rule of ours called so on the machine. */
  readonly name: string;
  /** The IPv4 addresses let in. */
  readonly sources: Arr.NonEmptyReadonlyArray<string>;
  /** To this TCP port of the machine. */
  readonly port: number;
}

/**
 * Takes a comment, and prints the positions of the datacenter's firewall rules with it, the highest first: deleting a
 * rule moves those after it up. Given a source and a port too, exits 0 if one rule has the comment and lets that source
 * in to that port, else 1.
 */
const rules = `pvesh get /cluster/firewall/rules --output-format json | perl -MJSON -e '
  my ($comment, $source, $port) = @ARGV;
  local $/;
  my @ours = grep { ($_->{comment} // "") eq $comment } @{decode_json(<STDIN>)};
  if (defined $source) {
    my $rule = $ours[0];
    exit 1 unless @ours == 1 && $rule->{enable} && $rule->{type} eq "in" && $rule->{action} eq "ACCEPT"
      && ($rule->{proto} // "") eq "tcp" && ($rule->{dport} // "") eq $port && ($rule->{source} // "") eq $source;
    exit 0;
  }
  print "$_\\n" for sort { $b <=> $a } map { $_->{pos} } @ours;
' `;

/**
 * Lets `sources` in to one TCP port of a Proxmox machine, through Proxmox VE's own firewall: a rule of its datacenter
 * level. The firewall itself, and who else it lets in, is the machine's: one that is off takes the rule all the same.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const MachineFirewallRule = (id: string, props: MachineFirewallRuleProps) => {
  const comment = quote(`infra-as-effect: ${props.name}`);
  const source = quote(Arr.join(props.sources, ","));
  const remove = `set -eu
positions=$(${rules}${comment})
for position in $positions; do pvesh delete "/cluster/firewall/rules/$position"; done`;
  return Host.Command(id, {
    host: props.host,
    run: `${remove}
pvesh create /cluster/firewall/rules --type in --action ACCEPT --proto tcp --dport ${props.port} --source ${source} --enable 1 --comment ${comment}`,
    check: `${rules}${comment} ${source} ${props.port}`,
    undo: remove,
  });
};
