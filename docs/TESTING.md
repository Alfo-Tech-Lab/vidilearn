# Testing & Validation Framework Specification

This document details the test harness built into the Vidilearn core engine to ensure scalability and offline correctness.

---

## 1. Test Harness Architecture

Vidilearn includes built-in commands to evaluate processing velocity, accuracy, and memory leak profiles.

### A. Test-Suite Execution (`test-suite`)
Executes validation assertions over structured JSON test cases.
* **Command**: `vidilearn test-suite datasets/youtube`
* **Asserts**: Checks transcript presence, minimum word counts, heading extraction, and metadata formatting.
* **Output**: Prints the Golden Benchmark Results report (Success rate, latency metrics, failed tests reasons).

### B. Embedding Benchmark (`benchmark`)
Measures the velocity of the local embedding tokenizer and vector layer.
* **Command**: `vidilearn benchmark`
* **Output**: Embedding throughput (chunks/min), embedding and search latency, process RSS (current and peak) and, separately, JS heap used.

### B2. Retrieval evaluation (`evaluate`)
For each query in a ground-truth file, finds the rank of the first result whose title contains `expected_document` and reports Hit@1, Hit@5, Hit@10 and MRR@10 with the number of queries. The default file is a 3-query sample in the repo; pass your own for meaningful numbers.
* **Command**: `vidilearn evaluate [--ground-truth <file>]`

### C. RAG check (`rag-test`, deprecated)
Checks 3 fixed queries: a query passes when the expected document is in the top 3 and the top chunk contains an expected keyword. Prints a pass rate (not precision) and exits 1 if any query fails. The default queries are about specific videos, so they fail unless those are ingested. To be replaced by a proper evaluation.
* **Command**: `vidilearn rag-test [--ground-truth <file>]`

### D. Memory Profile stress testing (`stress`)
Simulates constant chunk processing over time to detect potential memory leaks.
* **Command**: `vidilearn stress --hours 1`
* **Output**: Periodically logs the active heap memory usage.
