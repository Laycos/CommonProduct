/**
 * Browser entry point (`@n4a/common-products/browser`): scanners, labels,
 * printing and device profile. No secrets, no server adapters.
 */
export * from "./hidScanner.js";
export * from "./cameraScanner.js";
export * from "./labels.js";
export * from "./deviceProfile.js";
export { bindCommonBaseLocal, bindCommonBaseCloud } from "../adapters/commonbase/index.js";
