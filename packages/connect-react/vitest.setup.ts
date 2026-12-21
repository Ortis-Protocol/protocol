// `toBeInTheDocument` and friends are not in vitest core. Without this, component tests
// fail in a way that looks like the component is broken.
import "@testing-library/jest-dom/vitest";
