# Contributing

Start with a small synthetic example and describe the observation you expect in Dataflow, Buffers or Pipeline. A byte count, a particular dependency or the last reader of a buffer makes a useful regression test.

## Local checks

Use Node.js 22.18 or newer, npm and Python 3.10 or newer. From the project root run

```sh
npm ci
npm test
```

`npm test` builds the viewer before running the tests. The standalone HTML files are local build outputs and stay out of version control. Keep the public GitHub workflow and local-only viewer separate. Test network behavior with mocked responses.

## Examples and reports

- Write a minimal input from scratch. Use invented identifiers, shapes and addresses. Label any handwritten compiler-format or device fixture as synthetic.
- Keep production kernels, trace files, user reports, private URLs, screenshots of private work and machine configuration out of issues and commits. A replay URL can reveal parameters.
- Check the provenance and license of any new dependency or asset. Preserve attribution when redistributing third-party work.
- Describe changes in the model separately from measurements. Include the relevant input and the command or UI steps needed to reproduce the result.

See the [release checklist](docs/08-origin-release.md) and [project license](LICENSE).
