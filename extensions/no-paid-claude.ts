// Claude is used only through the Claude Code plan sign-in, never a metered API (owner rule, 2026-12-27).
// Model lists already leave Claude out; this stops the built-in provider catalogues, which cannot be trimmed.
const CLAUDE = /claude|anthropic/i;

export default function (pi: any) {
  pi.on("before_provider_request", (event: any, ctx: any) => {
    const asked = `${ctx.model?.provider ?? ""}/${ctx.model?.id ?? ""} ${event.payload?.model ?? ""}`;
    if (!CLAUDE.test(asked)) return;
    return { model: "claude-blocked-use-the-claude-code-plan" };
  });
}
