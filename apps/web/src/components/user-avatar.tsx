import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { agentSymbol } from "@kanvil/contracts/agents";
import { avatarInitials } from "@kanvil/contracts/users";
import { cn } from "@/lib/utils";
// An agent's symbol, sized to the text it precedes.
export function AgentSymbol({ agent, className }: { agent: string; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      aria-hidden="true"
      className={cn("inline size-[1em] shrink-0 align-[-0.125em]", className)}
    >
      <path d={agentSymbol(agent)} />
    </svg>
  );
}

export function UserAvatar({
  name,
  image,
  agent,
  className,
}: {
  name: string;
  image?: string | null | undefined;
  // Shows this agent's symbol in place of a person's photo or initials.
  agent?: string | null | undefined;
  className?: string;
}) {
  return (
    <Avatar
      aria-hidden="true"
      className={cn("size-8 overflow-hidden rounded-full text-xs", className)}
    >
      {image && !agent && <AvatarImage src={image} alt="" />}
      <AvatarFallback className="rounded-full bg-primary/10 font-medium text-primary text-[length:inherit]">
        {agent ? <AgentSymbol agent={agent} className="size-1/2" /> : avatarInitials(name)}
      </AvatarFallback>
    </Avatar>
  );
}

export function UserIdentity({
  name,
  email,
  image,
}: {
  name: string;
  email: string;
  image?: string | null | undefined;
}) {
  return (
    <span className="flex min-w-0 items-center gap-3">
      <UserAvatar name={name} image={image} />
      <span className="min-w-0">
        <span dir="auto" className="block wrap-anywhere whitespace-normal font-medium">
          {name}
        </span>
        <span className="block break-all whitespace-normal text-xs text-muted-foreground">
          {email}
        </span>
      </span>
    </span>
  );
}
