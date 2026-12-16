import { resolveJscLibrary } from "./ffi/resolver";

const check = ({ scope }: { scope: string }) => {
  if (scope === "quick")
    return [
      {
        id: "backend",
        label: "JavaScriptCore",
        status: "skip",
        detail: "Select --isolated-jsc to probe the native library.",
      },
    ] as const;
  const probe = resolveJscLibrary();
  if (probe.kind === "found")
    return [
      {
        id: "backend",
        label: "JavaScriptCore",
        status: "ok",
        detail: "Native library probe succeeded for " + probe.flavor + ".",
      },
    ] as const;
  return [
    {
      id: "backend",
      label: "JavaScriptCore",
      status: "warn",
      detail:
        "The provider could not find a native library. The Worker backend is available.",
      proposal: {
        id: "review-backend",
        summary:
          "Use the Worker backend or run isolated-jsc-doctor in your shell for platform-specific paths and installation hints.",
      },
    },
  ] as const;
};
export default { contract: 1, check } as const;
