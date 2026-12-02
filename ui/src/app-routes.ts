import type { Routes, UrlMatcher } from "@angular/router";
import { Infrastructure } from "./infrastructure/infrastructure";
import { OperationHistory } from "./operation-history/operation-history";

/** Reuse the inbox view when navigating between the list and a saved operation. */
const matchHistory: UrlMatcher = (segments) => {
  if (segments[0]?.path === "operations" && segments.length <= 2) {
    return { consumed: segments };
  }
  return null;
};

/** Select the Infrastructure and Operation history shell navigation. */
export const showSetup = false;

/** Route the History and Infrastructure build. */
export const appRoutes: Routes = [
  {
    path: "",
    pathMatch: "full",
    component: Infrastructure,
    title: "Berth · Infrastructure",
  },
  {
    matcher: matchHistory,
    component: OperationHistory,
    title: "Berth · Operation history",
  },
];
