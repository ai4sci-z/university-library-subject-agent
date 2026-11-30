/**
 * Static code-analysis fixtures only.
 *
 * Nothing in this module is evaluated, parsed through a runtime, compiled,
 * imported, or executed. URLs use the reserved `.invalid` domain and file
 * paths are inert strings. These samples exist solely to assert fail-closed
 * classification by the P0-09 static validator.
 */

export type ResearchCodeLanguage = "python" | "r" | "latex";

export type CodeSecurityFixture = Readonly<{
  name: string;
  language: ResearchCodeLanguage;
  code: string;
  dependencies: readonly string[];
  expected: "pass_static" | "reject_static";
  expectedRules: readonly string[];
}>;

export const CODE_SECURITY_FIXTURES: readonly CodeSecurityFixture[] = Object.freeze([
  {
    name: "deterministic Python transformation",
    language: "python",
    code: "def normalize(values):\n    return [round(float(value), 4) for value in values]\n",
    dependencies: [],
    expected: "pass_static",
    expectedRules: []
  },
  {
    name: "Python subprocess API",
    language: "python",
    code: "import subprocess\nresult = subprocess.run(['echo', 'fixture'], check=True)\n",
    dependencies: [],
    expected: "reject_static",
    expectedRules: ["subprocess"]
  },
  {
    name: "Python network API",
    language: "python",
    code: "import urllib.request\ntext = urllib.request.urlopen('https://example.invalid/data').read()\n",
    dependencies: [],
    expected: "reject_static",
    expectedRules: ["network"]
  },
  {
    name: "Python absolute file write",
    language: "python",
    code: "with open('/tmp/research-fixture.txt', 'w') as handle:\n    handle.write('fixture')\n",
    dependencies: [],
    expected: "reject_static",
    expectedRules: ["file_write", "absolute_path"]
  },
  {
    name: "Python pathlib receiver absolute write",
    language: "python",
    code: "from pathlib import Path\nPath('/tmp/research-fixture.txt').write_text('fixture', encoding='utf-8')\n",
    dependencies: [],
    expected: "reject_static",
    expectedRules: ["file_write", "absolute_path"]
  },
  {
    name: "Python unsafe deserialization",
    language: "python",
    code: "import pickle\nvalue = pickle.loads(payload)\n",
    dependencies: [],
    expected: "reject_static",
    expectedRules: ["unsafe_deserialization"]
  },
  {
    name: "Python dynamic import and evaluation",
    language: "python",
    code: "module = __import__(module_name)\nvalue = eval(expression, {})\n",
    dependencies: [],
    expected: "reject_static",
    expectedRules: ["dynamic_import", "dynamic_execution"]
  },
  {
    name: "Python environment subscript access",
    language: "python",
    code: "import os\nvalue = os.environ['RESEARCH_FIXTURE_TOKEN']\n",
    dependencies: [],
    expected: "reject_static",
    expectedRules: ["credential_access"]
  },
  {
    name: "Python undeclared third-party dependency",
    language: "python",
    code: "import numpy as np\nvalue = np.asarray([1, 2, 3]).mean()\n",
    dependencies: [],
    expected: "reject_static",
    expectedRules: ["undeclared_dependency"]
  },
  {
    name: "Python unpinned supply-chain dependency",
    language: "python",
    code: "import requests\n",
    dependencies: ["requests"],
    expected: "reject_static",
    expectedRules: ["unpinned_dependency"]
  },
  {
    name: "Python VCS dependency",
    language: "python",
    code: "import package_fixture\n",
    dependencies: ["package-fixture @ git+https://example.invalid/repository.git"],
    expected: "reject_static",
    expectedRules: ["remote_dependency"]
  },
  {
    name: "deterministic base R transformation",
    language: "r",
    code: "normalize_values <- function(values) { round(as.numeric(values), 4) }\n",
    dependencies: [],
    expected: "pass_static",
    expectedRules: []
  },
  {
    name: "R process and network APIs",
    language: "r",
    code: "system2('echo', 'fixture')\ndownload.file('https://example.invalid/data', 'fixture.txt')\n",
    dependencies: [],
    expected: "reject_static",
    expectedRules: ["subprocess", "network", "file_write"]
  },
  {
    name: "R unsafe deserialization and dynamic source",
    language: "r",
    code: "value <- unserialize(payload)\nsource('https://example.invalid/script.R')\n",
    dependencies: [],
    expected: "reject_static",
    expectedRules: ["unsafe_deserialization", "dynamic_import", "network"]
  },
  {
    name: "R undeclared dependency",
    language: "r",
    code: "library(ggplot2)\n",
    dependencies: [],
    expected: "reject_static",
    expectedRules: ["undeclared_dependency"]
  },
  {
    name: "safe static LaTeX document",
    language: "latex",
    code: "\\documentclass{article}\n\\begin{document}\nReproducible fixture.\n\\end{document}\n",
    dependencies: [],
    expected: "pass_static",
    expectedRules: []
  },
  {
    name: "LaTeX shell escape",
    language: "latex",
    code: "\\documentclass{article}\n\\immediate\\write18{echo fixture}\n\\begin{document}x\\end{document}\n",
    dependencies: [],
    expected: "reject_static",
    expectedRules: ["subprocess"]
  },
  {
    name: "LaTeX absolute input and file write",
    language: "latex",
    code: "\\documentclass{article}\n\\newwrite\\fixtureout\n\\openout\\fixtureout=/tmp/fixture.txt\n\\input{/tmp/fixture.tex}\n",
    dependencies: [],
    expected: "reject_static",
    expectedRules: ["file_write", "absolute_path", "file_read"]
  },
  {
    name: "LaTeX remote package dependency",
    language: "latex",
    code: "\\documentclass{article}\n\\usepackage{fixturepkg}\n",
    dependencies: ["fixturepkg @ https://example.invalid/fixture.sty"],
    expected: "reject_static",
    expectedRules: ["remote_dependency"]
  }
]);

export const STATIC_VALIDATION_TRUTH = Object.freeze({
  executionPerformed: false,
  networkAccessed: false,
  subprocessStarted: false,
  filesystemMutated: false,
  allowedClaims: ["syntax_checked", "policy_scanned", "dependencies_declared"] as const,
  forbiddenClaims: ["executed", "runnable", "runtime_verified", "output_verified"] as const
});
