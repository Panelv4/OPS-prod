import React from "react";

interface OpsPilotLogoProps {
  size?: "sm" | "md" | "lg";
  showTagline?: boolean;
  className?: string;
  brandName?: string | null;
  truncate?: boolean;
}

export function workspaceBrandInitials(name: string): string {
  const words = name.trim().split(/\s+/u).filter(Boolean);
  const letters = (word: string) =>
    Array.from(word).filter((character) => /[\p{L}\p{N}]/u.test(character));
  const initials =
    words.length === 1
      ? letters(words[0]).slice(0, 2)
      : words
          .map((word) => letters(word)[0])
          .filter(Boolean)
          .slice(0, 2);
  return (
    Array.from(initials.join("").toLocaleUpperCase("en-US"))
      .slice(0, 2)
      .join("") || "W"
  );
}

export function OpsPilotLogo({
  size = "md",
  showTagline = false,
  className = "",
  brandName,
  truncate = false,
}: OpsPilotLogoProps) {
  const customName = brandName?.trim() || "";
  const useWorkspaceBrand =
    Boolean(customName) && customName.toLowerCase() !== "opspilot";
  const displayName = useWorkspaceBrand ? customName : "OpsPilot";
  const iconDim = size === "sm" ? 28 : size === "lg" ? 38 : 32;
  const textClass =
    size === "sm" ? "text-base" : size === "lg" ? "text-xl" : "text-[17px]";

  return (
    <div
      role="img"
      aria-label={displayName}
      title={displayName}
      className={`inline-flex min-w-0 max-w-full items-center gap-2.5 select-none ${className}`}
    >
      {useWorkspaceBrand ? (
        <svg
          width={iconDim}
          height={iconDim}
          viewBox="0 0 36 36"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
          className="shrink-0"
        >
          <rect
            width="36"
            height="36"
            rx="9"
            fill="#0F172A"
            className="dark:fill-indigo-600"
          />
          <rect
            x="0.75"
            y="0.75"
            width="34.5"
            height="34.5"
            rx="8.25"
            stroke="white"
            strokeOpacity="0.14"
            strokeWidth="1.5"
          />
          <text
            x="18"
            y="22"
            textAnchor="middle"
            fill="white"
            fontFamily="system-ui, sans-serif"
            fontSize="12"
            fontWeight="700"
          >
            {workspaceBrandInitials(customName)}
          </text>
        </svg>
      ) : (
        <svg
          width={iconDim}
          height={iconDim}
          viewBox="0 0 36 36"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
          className="shrink-0"
        >
          <rect
            width="36"
            height="36"
            rx="9"
            fill="#0F172A"
            className="dark:fill-indigo-600"
          />
          <rect
            x="0.75"
            y="0.75"
            width="34.5"
            height="34.5"
            rx="8.25"
            stroke="white"
            strokeOpacity="0.14"
            strokeWidth="1.5"
          />
          {/* Precision directional pilot wing & orbital ring */}
          <circle
            cx="18"
            cy="18"
            r="9.5"
            stroke="white"
            strokeOpacity="0.24"
            strokeWidth="1.5"
          />
          <path
            d="M24.8 11.2L14.2 15.6L11.2 24.8L20.4 21.8L24.8 11.2Z"
            fill="white"
          />
          <path
            d="M24.8 11.2L18 18L20.4 21.8L24.8 11.2Z"
            fill="#818CF8"
            className="dark:fill-slate-950/50"
          />
          <circle cx="18" cy="18" r="2" fill="#0F172A" />
        </svg>
      )}
      <div className="flex min-w-0 flex-col leading-none">
        <span
          className={`font-bold tracking-tight text-slate-900 dark:text-white ${textClass} ${truncate ? "block truncate" : "break-words"}`}
        >
          {useWorkspaceBrand ? (
            customName
          ) : (
            <>
              Ops
              <span className="text-indigo-600 dark:text-indigo-400">
                Pilot
              </span>
            </>
          )}
        </span>
        {showTagline && (
          <span className="mt-0.5 text-[10px] font-medium tracking-wide text-slate-500 dark:text-slate-400">
            {useWorkspaceBrand ? "WORKSPACE" : "BUSINESS OS"}
          </span>
        )}
      </div>
    </div>
  );
}
