import "@testing-library/jest-dom";
import { configure } from "@testing-library/react";

// `waitFor`/`findBy*` give up after 1 s by default. A jsdom render of a real
// component under load (CI runners are shared; locally, beside a Docker build)
// was measured past 1.1 s while the same test takes ~0.5 s on a quiet machine.
// 5 s still fails a component that never renders — it only stops failing one
// that renders slowly. `testTimeout` in jest.config.js is raised to fit it.
configure({ asyncUtilTimeout: 5_000 });
