# KernelTempo

[Open the viewer](https://lijiahang226.github.io/kerneltempo/) · [Download the offline bundle](https://github.com/lijiahang226/kerneltempo/releases/latest) · [中文使用指南](docs/09-usage.md)

Explore a TileLang kernel in the browser. Trace a value from a memory transfer to its last reader, find when a buffer can be reused, and compare how two versions schedule work.

**Dataflow** connects producers and consumers. **Buffers** shows live ranges and peak storage. **Pipeline** shows dependency order or estimated time, with a closer view of supported Vector instructions. Compare up to 64 shapes and select a row to inspect both timelines.

## Try it in a browser

[Open the viewer](https://lijiahang226.github.io/kerneltempo/) and choose **Open example** to explore the built-in pipeline. For a local-only session, download the **Offline** ZIP from [Releases](https://github.com/lijiahang226/kerneltempo/releases/latest), extract it and open its `index.html`. The ZIP contains all the files used below. Source analysis reads a supported subset of Python as text. It requires no Python runtime, compiler or accelerator.

1. Drop [blend_serial.py](examples/blend_serial.py) and [blend.py](examples/blend.py) together. Check the order, keep `rounds=4` and `width=128`, then choose **Compare pipelines**.
2. Inspect **Buffers**. Double buffering changes the declared storage from 1,536 B to 3,072 B. Peak live storage changes from 1,536 B to 2,048 B because the six buffers do not all hold live values at once. Each version requests 4,096 B of input and 2,048 B of output.
3. Choose **Edit inputs → Multiple shapes** to compare different row counts. Inspect a result in **Pipeline**. Overlap, bubbles, dependency delays and load distribution are estimates.
4. For a single input with two consumers, drop [split-tone.json](examples/split-tone.json). Follow **Load Pixels** to **Scale row** and **Shift row**. See the [walkthrough](docs/12-operator.md) for the byte counts and buffer trial.

All bundled examples are original synthetic fixtures. The hand-authored [compiler-format example](examples/split_tone.asc) illustrates the parser input. It has never been compiled or profiled.

## Public links and privacy

Paste a public GitHub pull request or commit URL into the [online viewer](https://lijiahang226.github.io/kerneltempo/). Select a changed Python file, verify the versions, and check the inferred inputs. **Share** makes a replay link on a hosted site. Anyone with the link can read the source references, shapes, control values and chip selection. Edited timing and Roofline settings require explicit opt-in. Offline HTML retains custom settings.

To reopen a link shared before the rename, paste the full URL into the [KernelTempo viewer](https://lijiahang226.github.io/kerneltempo/) and choose **Open analysis**.

For a single kernel, **Trial shapes** checks a few input sets and shows how many sampled blocks have work. Select a different trial to inspect another path. Check **Imports & host files** for the source of inferred values or attach local Python modules. Review **Example** and **Trial** values before using the estimates. **Fill all blanks** completes missing inputs. **Save defaults** remembers the chip and changed scalars for the same files and kernel in this browser. [Input guide](docs/OFFLINE.md#shape--constants)

Local files stay in the browser. Public links load repository names, revisions and file paths through the [optional Cloudflare Worker](worker/README.md) or directly from GitHub in standalone builds. The Worker uses a dedicated OAuth app to read public data. It never needs your GitHub login. Inspect reports and agent briefs before sharing them. They can include identifiers, shape values, source locations and imported measurements.

For separate `T.Cube()` and `T.Vector(...)` scopes, choose **Simulate pipeline** or open two files and choose **Compare pipelines**. For GitHub sources the viewer reads directly imported sibling modules at each selected revision before suggesting inputs. Review imported constants and illustrative branch controls under **Shape & branch controls**. For local files, add the helpers there yourself. Use **Inspect structure** to follow buffers through alternative branches without resolving a shape.

- In **Pipeline**, select a wait to follow its producers. **Critical path** highlights events with zero slack under the selected queue order. The two versions share a time axis.
- **What-if** reschedules a block or the full grid with one rate, transfer volume or handoff cost changed at a time.
- **Grid** shows modeled loads for every Cube group. Select a group to inspect its longest block. Estimates depend on the chosen branch, block placement and rate assumptions.

## What the numbers mean

The viewer models selected source paths and reports incomplete coverage. Logical slots show order. Time estimates depend on editable peak rates, efficiencies and costs. They cannot establish actual speedup or prove that a wait can be removed. Device captures can be imported separately.

Select **Target chip** to fill in Cube and Vector core counts, compute peaks and memory bandwidth. Ascend 950DT has three configurations (36, 32 or 28 Cube cores) and 950PR has two (32 or 28). The default stays at 950DT with 32 Cube and 64 Vector cores. **Performance → Roofline** uses per-group shares for single blocks and device peaks for full launches. The [official Ascend processor page](https://www.hiascend.com/zh/hardware/processor) links to [Huawei’s Ascend 950 NPU Architecture White Paper, Table 3-1, pp. 13–14](https://public-download.obs.cn-east-2.myhuaweicloud.com/ascend/%E6%98%87%E8%85%BE950%20NPU%E6%9E%B6%E6%9E%84%E7%99%BD%E7%9A%AE%E4%B9%A6.pdf#page=13). Check the [model assumptions](docs/19-estimate.md) before comparing results across configurations.

## Build and test

Use Node.js 22.18 or newer and npm. Install Python 3.10 or newer for the full test suite and the `extract` and `tir` commands.

```sh
npm ci
npm test
```

Running `npm test` first builds `index.html` and `offline.html` in the project root. To build without testing, run `npm run build`. The repository tracks their source files. The [Pages workflow](.github/workflows/pages.yml) publishes only the online entry point after tests pass on `main`.

Recreate the Split Tone report and generate a brief from it. Pick unused output filenames.

```sh
node collector/cli.mjs extract examples/split_tone.py --generated examples/split_tone.asc --origin "Synthetic split tone" --out split-tone.html
node collector/cli.mjs brief split-tone.html --out split-tone.md
```

Use a new directory outside the project for each build. The site contains one HTML file. The offline bundle also includes the examples, notices and a checksum manifest.

```sh
npm run site -- ../lab-site
npm run package -- ../lab-offline
```

## Documentation

The interface is in English. The detailed guides are in Chinese.

- [Getting started](docs/09-usage.md) · [GitHub and sharing](docs/21-github.md) · [Source and shapes](docs/18-source.md) · [Vector instructions](docs/20-vector.md)
- [Compiler output](docs/13-extract.md) · [TIR](docs/14-tir.md) · [Device activity](docs/10-device.md) · [Instruction evidence](docs/11-instructions.md)
- [Review](docs/15-review.md) · [Performance](docs/16-performance.md) · [Agent briefs](docs/17-agent.md) · [Agent skill](skills/kerneltempo/SKILL.md)
- [Scope](docs/01-scope.md) · [Roadmap](docs/02-plan.md) · [Architecture](docs/03-architecture.md) · [Data contracts](docs/04-data.md) · [Metrics](docs/05-analysis.md) · [Interaction](docs/06-interaction.md) · [Validation](docs/07-acceptance.md)

## License

KernelTempo is licensed under [Apache-2.0](LICENSE). The bundled parser components retain their [MIT notices](THIRD_PARTY_NOTICES.txt). See [provenance and release checks](docs/08-origin-release.md) and [contribution guidelines](CONTRIBUTING.md).
