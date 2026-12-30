# Contributing

**Something is wrong, or missing?** Open an [issue](https://github.com/vermaakarsh/entropy/issues). For a security
problem use [Report a vulnerability](https://github.com/vermaakarsh/entropy/security/advisories/new) instead.

**A change:**

1. Branch from `dev`: `git switch dev && git switch -c my-change`.
2. Change it, and add a test that fails without your change.
3. Run the three checks:

   ```sh
   npm test
   node scripts/check-skills.mjs
   node scripts/gate.mjs run --base origin/dev
   ```

4. Open a pull request against `dev`. CI judges it with `dev`'s copy of the gate and with yours. It is squashed into
   one commit.

`main` holds only releases, and gets them from `dev`; see [RELEASING.md](RELEASING.md). Plugin users get `main`.

What matters most here:

- A red check never passes. In doubt, the gate fails or says that it could not tell.
- No dependencies, and no model in the programs.
- Four skills and six scripts. A new one replaces an old one; see [SCOPE.md](SCOPE.md) for what stays out.
