# KernelTempo

Offline viewer · Synthetic examples only

Open `index.html` in a recent desktop browser. It works offline. Drop files onto the page or use **Open**. The viewer reads TileLang Python as text and never imports or runs a kernel. The bundled examples illustrate the source model. They have not been compiled or run on a device.

For kernels with separate Cube and Vector scopes, **Inspect structure** shows source references and flags across both sides of conditions. Loop bodies appear once at each call site.

Choose **Simulate pipeline** to estimate one block. Open **Shape & branch controls** and select the imported Python helpers together for each local source. The viewer parses these files without executing them and recalculates the suggestions. For a GitHub source, simulation first tries named imports such as `from .layout import WIDTH` in the same directory and commit. Each version accepts up to eight helpers totalling 1 MiB. Local files never trigger a lookup. If a dimension is invalid, the error highlights the expression and links to the inputs used to calculate it.

For a token batch with cumulative ends, the first preview distributes tokens across sequences and suggests up to one block per Cube core. Check the launch and lengths against your caller. A smaller final end can represent padding. A kernel may still clear and write those rows after its last matrix operation, which affects the estimated compute gaps.

The first preview and **Reset suggestions** can use consecutive integers for missing control values in local buffers. The chart names these illustrative controls. Check the assumed branch before interpreting results. Replace a suggestion with an integer array or a sequence such as `{"sequence": 0, "patch": {"7": -1}}`, which supplies the index at each position except position 7. **Run simulation** uses your edited scenario and reports missing values.

Choose a wait in the list to see matching signal locations. Cross-core wait merges intervals during which any receiving pipe was blocked. The smaller number below it measures the intersection with internal compute gaps. Other pipes can keep working during a wait. The estimate excludes device launch, caching and compiler scheduling. A cycle or an unpaired flag stops the simulation.

**Critical path** highlights events with zero slack and lists one chain through any ties. Slack tells you how long an event can be delayed without extending the block under the current resource order. The wait inspector also reports how much waiting overlaps computation or transfers.

**What-if** varies one assumption at a time. Select **Full grid** to include every block. **Grid** assigns successive blocks round-robin to Cube groups. Select a cell to see work, traffic and the longest block assigned to that group. An incomplete scan withholds grid totals.

Drop two split kernels to **Compare pipelines** on one time axis. Both versions use the same chip and scenario. Their tensor types and shapes must agree. Check that the versions perform equivalent work. If block counts differ, use the full-grid comparison. A negative span delta means the second version is faster in the model.

## Split Tone

Open `split-tone.json` and select **Load Pixels**. In **Dataflow**, follow the two readers. In **Buffers**, check when the next row can overwrite the input. In **Pipeline**, inspect the order of the transfers and both computations. Open `split_tone.py` separately to inspect the source model. The paired `split_tone.asc` is a handwritten illustration of compiler output syntax for the CLI parser.

## Target chip

Choose an Ascend 950DT (36, 32 or 28 Cube cores) or 950PR (32 or 28) configuration. C and V give the Cube and Vector core counts. The preview shows device peaks from the Ascend 950 NPU Architecture White Paper, Table 3-1. Efficiencies and fixed costs are assumptions. Use **Pipeline → Edit model** to change them. **Performance → Roofline** applies a per-group share for block work and device peaks for a full launch.

## Shape & constants

For GitHub sources the viewer can read named sibling imports and up to three nearby changed Python files at the same revision. Local analysis reads only the files you select. Use **Imports & host files** to add definitions or a caller. Each version accepts up to eight modules totalling 1 MiB. Python never runs. The parser recognizes simple scalar expressions, named imports, some factory calls, early returns and ordered `NamedTuple` tables. Check the source when a value depends on a runtime dispatch or an unsupported expression.

**Trial shapes** checks a small set of examples for a fresh single source. **Initial** uses inferred settings. **Longer**, **Boundary** and **Grid** vary the work size. **Branch** tries to reach a path guarded by an input threshold. The selection favors samples without errors, computation, input transfers and active blocks. Estimated time and bubble percentage do not affect selection. Each trial probes up to four logical blocks. **Partial** identifies an unresolved block and the viewer may show another block. A successful sample does not establish full grid coverage, a valid host launch or numerical correctness.

The viewer leaves saved inputs and paired workloads in place. Check inferred strides and control arrays after changing a shape. If two revisions import different values for the same constant, the form separates them as **A** and **B**. Verify that the two workloads are comparable.

Start with the filled count. **Default** and **Call** show the source line. **Example** marks a trial value. **Chip** and **Derived** update with the target and shape. Expand **More inputs** to check constants and control arrays. A filled form can still contain assumptions. Check the generated strides against your layout and replace synthetic control arrays when the execution path matters.

**Fill all blanks** completes every empty field and keeps your entries. It tries source values, constraints and shape calculations first. Check **Trial** values before analyzing a real workload. These can include generic numbers, text and zero-filled control arrays. Unknown sizes and arrays above 4,096 entries get a single zero placeholder. A placeholder may need replacing before analysis can run. Conflicting requirements across two files still appear as warnings.

If analysis stops, check the highlighted expression. A red field points to a specific invalid value. Select its link to edit the value, even under **More inputs**. Amber fields are related inputs that may help explain the expression. An unsupported call highlights the operation itself. A kernel handle used by `T.match_buffer` requires no scalar input.

**Save defaults** stores the target chip and changed scalar inputs in this browser for the same file contents and kernel selection. A pair has its own preset, in file order. Local files and GitHub imports have separate presets. The preset excludes source text, control arrays and batch rows. **Forget** removes it and keeps the current form open. Shared links use their own inputs. Browser settings can prevent storage, especially for local files.

Choose a source call to apply its arguments while keeping edited fields. For a shape such as `rounds`, pick a number to change that dimension. For two files, **Use all 3** opens an editable batch of the suggested values. **Reset inputs** clears the batch and restores the initial settings for the selected kernel and chip.

## First comparison

1. Open **Dataflow**, **Buffers** and **Pipeline** to inspect the built-in row blend.
2. Drop `blend_serial.py` and `blend.py` together, or open the first file and select **Add After…** for the second. Set the serial file as Before. Use the same width and round count. Choose **Compare pipelines**.
3. Check grid time, GM overlap, compute gaps, dependency wait, active group spread and block UB peak. The full table also includes block time. These examples intentionally launch one block.
4. Select **Critical path** to locate operations that determine the modeled finish. **Buffer peaks** shows the live bytes at the first peak. **Coverage & assumptions** lists the evidence available for the selected block.
5. For a batch, choose **Multiple shapes → Boundary sweep**. Try `rounds`, tile size 4, two multiples. Select any result row to inspect that pair.
6. Open `pack.py` on its own. The Buffers view shows two half-open byte ranges in one allocation. The store depends on both writes.

Faded cells show inherited values. Duplicate warnings use the resolved inputs, including control arrays. For long comparisons, search for a value like `8` or a row like `#3` in **Find shape** or type `After #10` in **Find operation**. Press Enter to advance or Shift + Enter to go back. Zoom the shared time axis and drag the position slider to inspect nearby work. Swipe the metrics table horizontally on narrow screens.

## Inspect a Vector scope

Drop `vector.py`, choose **Generate views** and click **Vector instructions**. Select **#5 vadd**. Follow the input links to its mask and operands. Click a time bar or instruction row to change focus. Search by number, opcode or Python line. Left and right arrow keys step through source order. Escape returns to the outer operation. On small screens use the three tabs and expand **Stats**. On a paired timeline select a Vector operation on either side first. **Save → Agent brief** identifies that side, source hash, operation and instruction. Other tabs show After. Return to Compare for the selected Before operation.

The diagram models one issue per track per logical slot. Slots have no fixed duration. UB counts represent requested bytes. Activity can be unknown for a runtime predicate. Live values are logical results, and register allocation depends on the compiler.

## Reading estimates

The time model uses source dependencies, assumed chip rates and a resource schedule. It omits compiler transformations, cache effects and launch overhead. Stage offsets set logical wave order. They do not specify physical latency. Only statically bounded local copy regions are split. Other accesses can retain conservative dependencies. There is a limit of 512 operations per selected path and 64 shapes per batch. If a grid is incomplete, the viewer withholds grid estimates.

Share links use the selected chip preset unless you opt in to include custom timing and Roofline settings. Recipients can still read all shapes and control values. Save an offline HTML report to preserve the selection, comparison and edited settings. **Agent brief** exports a text summary. Review names, inputs and other metadata before sharing. Only open HTML from a trusted source. To inspect an untrusted report, import its data into a trusted local copy.

The manifest records the build version, component versions and file hashes. Third-party notices apply to their respective components. KernelTempo is distributed under Apache-2.0. See `LICENSE` and `THIRD_PARTY_NOTICES.txt`.
