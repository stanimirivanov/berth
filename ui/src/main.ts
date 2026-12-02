import { MATERIAL_ANIMATIONS } from "@angular/material/core";
import { bootstrapApplication } from "@angular/platform-browser";
import { provideRouter, UrlSerializer } from "@angular/router";
import { App } from "./app";
import { appRoutes } from "./app-routes";
import { OperationUrlSerializer } from "./operation-history/operation-url-serializer";

bootstrapApplication(App, {
  providers: [
    // The default motion path asks CDK to inject an unapproved style element.
    { provide: MATERIAL_ANIMATIONS, useValue: { animationsDisabled: true } },
    { provide: UrlSerializer, useClass: OperationUrlSerializer },
    provideRouter(appRoutes),
  ],
});
