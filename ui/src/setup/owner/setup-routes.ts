import type { Routes } from "@angular/router";

/** Select the owner Setup shell navigation. */
export const showSetup = true;

/** Route the owner-only build directly to Setup. */
export const appRoutes: Routes = [
  { path: "", pathMatch: "full", redirectTo: "setup" },
  {
    path: "setup",
    loadComponent: () =>
      import("../setup-page").then(({ SetupPage }) => SetupPage),
    title: "Berth · Setup",
  },
];
