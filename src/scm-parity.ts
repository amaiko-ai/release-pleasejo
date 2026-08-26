// Copyright 2026 Amaiko
// Licensed under the Apache License, Version 2.0

import type {Scm} from './scm-types';
import type {ForgejoApi} from './forgejo-api';

/**
 * Compile-time guard for the ONE contract violation `implements Scm` misses.
 *
 * TypeScript deliberately lets a method with FEWER parameters satisfy an
 * interface declaring more -- a function free to ignore arguments is a safe
 * substitute. Sound in general; dangerous here, because the trailing parameter
 * of these methods is nearly always `branch` or `ref`. An implementation that
 * drops it compiles clean and then reads the WRONG BRANCH at runtime, which
 * surfaces as release-please computing a version from the wrong history rather
 * than as an error anyone would notice.
 *
 * Empirically established against this codebase before writing this file --
 * with `implements Scm` in place, tsc rejects a wrong return type, a wrong
 * parameter type and a missing method, and ACCEPTS a dropped trailing
 * parameter. This closes exactly that hole.
 *
 * It is types only: no runtime cost, no test runner, and it cannot rot into a
 * vacuous pass because a mismatch is a compile error listing the method names.
 * Deliberately not written with the TypeScript compiler API -- typescript@7 is
 * the native port and its npm package exposes two exports, not a compiler.
 */

type Arity<F> = F extends (...args: infer P) => unknown ? P['length'] : never;

type MethodKeys<T> = {
  [K in keyof T]-?: T[K] extends (...args: never[]) => unknown ? K : never;
}[keyof T];

/**
 * Resolves to the union of method names whose arity disagrees, or `never` when
 * they all match. The assignment below is what turns that into a build failure.
 */
type ArityMismatches = {
  [K in MethodKeys<Scm> & MethodKeys<ForgejoApi>]: Arity<Scm[K]> extends Arity<
    ForgejoApi[K]
  >
    ? Arity<ForgejoApi[K]> extends Arity<Scm[K]>
      ? never
      : K
    : K;
}[MethodKeys<Scm> & MethodKeys<ForgejoApi>];

/**
 * Fails to compile unless `T` is `never`.
 *
 * NOTE the direction. The obvious spelling -- `const x: ArityMismatches =
 * undefined as never` -- is VACUOUS: `never` is assignable to every type, so it
 * compiles no matter what the union contains. That version was written first
 * here and silently passed a deliberately broken implementation. A constraint
 * is the only formulation that actually bites.
 */
type ExpectNever<T extends never> = T;

// If this fails to compile, the error names every method whose parameter list
// drifted from the interface. That IS the test.
export type _ScmArityIsExact = ExpectNever<ArityMismatches>;
