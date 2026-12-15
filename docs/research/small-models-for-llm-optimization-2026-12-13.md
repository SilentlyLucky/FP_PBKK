# Using small models around a stronger LLM

Research review prepared 13 December 2026 for PromptLab's Qwen optimizer and Claude target.

## Scope and method

I searched public arXiv and OpenAlex records for prompt optimization, prompt/context compression, LLM judges, verifiers, self-correction, routing/cascades, RAG query rewriting, and agent evaluation. I also searched GitHub repositories and checked repository metadata and selected READMEs for implementation frameworks. The inventory below contains 103 paper/journal/conference/preprint records and 25 repositories (128 references total). It is a screened reference set, not a claim that every full paper was read end-to-end. The design conclusions below draw most heavily on the studies about prompt optimization, information preservation, judge reliability, small-model verification, and cost-aware routing. Recent 2026 works are identified as recent/preprint evidence where applicable; they should not be treated as settled consensus.

## Findings

### 1. Prompt optimization needs an objective and examples

Automatic prompt optimizers such as OPRO, APE, ProTeGi, PromptAgent, EvoPrompt, DSPy/MIPRO, and TextGrad search over candidate instructions using a task-specific signal or evaluation cases. Meta Prompt Ops' repository describes Prompt Duel Optimizer, which uses pairwise preference feedback with a dueling-bandit strategy. That is a useful offline optimization direction: compare target outputs for candidate prompts and retain a prompt only when it wins on representative cases. It still depends on a reliable judge and target-model calls, so it is not a free universal runtime pass.

These systems are not evidence that a small model can safely paraphrase any live user request without supervision. Prompt changes should be compared on representative held-out examples, with correctness and task adherence ahead of brevity. A fixed evaluation set also exposes prompt overfitting and reward/judge exploitation.

For PromptLab, Qwen should remain a bounded planner and conservative editor. A rewrite should be accepted only when it preserves the user's request, scope, constraints, evidence boundaries, and output requirements. The server should retain the original prompt and fall back to it when required anchors or literals are missing. A lower token count by itself is not a successful optimization.

### 2. Compression methods are task-aware, and compression can lose facts

LLMLingua-2 frames compression as extractive token selection learned from distilled data. RECOMP and related work tailor compression to the downstream question or retrieval context. The rate-distortion and information-preservation studies evaluate not only compression ratio but also downstream accuracy, grounding, and whether details survive. Their shared practical lesson is that free-form generative paraphrase is a risky substitute for a trained/task-aware compressor.

The cookie example exposed exactly this failure: the original asked how many cookies remained available overall, while Qwen changed the requested scope to cookies left in the trays. The original answer key of 67 was also wrong for the original wording; if the 23 moved cookies were not eaten, 90 remained available. A benchmark must annotate the requested quantity and scope correctly before it can score optimizer quality.

### 3. Small judges are useful only within a validated task boundary

LLM-as-a-judge research documents position, verbosity, preference, and domain biases. Recent SLM judge studies show promise for reference-guided or rubric-bounded correctness tasks, but performance varies by task and language. That evidence does not support using the same small Qwen as a universal judge of arbitrary Claude answers. The question is not whether a judge can emit a verdict; it is whether its verdict is calibrated against human or deterministic ground truth for the specific task.

### 4. Self-correction needs an external signal

Self-Refine and Reflexion show ways to use feedback in bounded loops, while CRITIC grounds critique in tool interaction. Conversely, work on language models' inability to self-correct without reliable feedback and work on small models needing strong verifiers caution against loops driven only by a model's own confidence. The most useful validators have evidence outside the candidate answer: a schema parser, tests, an answer key/calculator, tool result, source entailment check, or a human-approved rubric.

### 5. Routing and selective escalation beat running every stage on every request

FrugalGPT, RouteLLM, RouterBench, and related work treat model choice as a quality/cost decision. They use measured capability, preference data, confidence, budget, or a calibrated router. They do not establish that an extra model pass on every request is free. The extra pass adds latency and can introduce false positives or change a correct answer.

### 6. Architecture decision for PromptLab

- **Before Claude:** Keep Qwen's bounded decision/retrieval role. Tighten its provider-neutral instructions to preserve intent and boundaries across domains. Protect explicit request/question sentences and existing literals. If the rewrite violates these server-checkable invariants, select the original prompt rather than failing the run.
- **During Claude generation:** Do not run Qwen as an always-on parallel answer judge. It cannot assess the final answer until answer tokens exist; judging partial streams adds complexity and noisy early verdicts.
- **After Claude:** Keep Claude's answer as the user-visible response. Do not send it through Qwen for style paraphrasing: that can introduce a second semantic change, obscure which model produced the answer, and add latency. Current Workspace code returns the target response text directly.
- **Repair loop:** Do not add a general self-critique loop. Add a selective, single repair only when an independent check identifies a concrete failure that the target can fix: invalid JSON/schema, failed code test, incorrect deterministic calculation, missing required citation, or a source claim contradicted by retrieved evidence. Re-check after repair and stop; if no verifier can decide, keep Claude's first answer.
- **Output quality:** Enforce explicit output contracts deterministically where possible. For RAG, check source attribution/grounding; for code, run project checks when the user requested them; for structured output, parse the schema. Let Claude handle wording and readability.
- **Benchmark gate:** score semantic preservation separately from answer correctness, format, Claude-only tokens, and end-to-end latency. Mark a rewrite as harmful if it changes the request even when it happens to produce the fixture's expected number. Correct the cookie fixture before using that row in aggregate claims.

This design keeps Qwen's current work ahead of the target, where it can select context or offer a cautious rewrite, while preserving the target's final wording. It uses independent checks only where there is something concrete to verify.

## Screened references (103 papers and 25 repositories)

### Prompt optimization

1. Zhou et al., “Large Language Models Are Human-Level Prompt Engineers” (APE, 2023). [arXiv](https://arxiv.org/abs/2211.01910)
2. Yang et al., “Large Language Models as Optimizers” (OPRO, 2024). [arXiv](https://arxiv.org/abs/2309.03409)
3. Pryzant et al., “Automatic Prompt Optimization with ‘Gradient Descent’ and Beam Search” (ProTeGi, EMNLP 2023). [ACL Anthology](https://doi.org/10.18653/v1/2023.emnlp-main.494)
4. Fernando et al., “Promptbreeder: Self-Referential Self-Improvement Via Prompt Evolution” (ICML 2024). [arXiv](https://arxiv.org/abs/2309.16797)
5. Guo et al., “EvoPrompt: Connecting LLMs with Evolutionary Algorithms Yields Powerful Prompt Optimizers” (ICLR 2024). [arXiv](https://arxiv.org/abs/2309.08532)
6. Deng et al., “RLPrompt: Optimizing Discrete Text Prompts with Reinforcement Learning” (EMNLP 2022). [ACL Anthology](https://doi.org/10.18653/v1/2022.emnlp-main.222)
7. Khattab et al., “DSPy: Compiling Declarative Language Model Calls into Self-Improving Pipelines” (ICLR 2024). [arXiv](https://arxiv.org/abs/2310.03714)
8. Opsahl-Ong et al., “Optimizing Instructions and Demonstrations for Multi-Stage Language Model Programs” (MIPRO, EMNLP 2024). [ACL Anthology](https://doi.org/10.18653/v1/2024.emnlp-main.525)
9. Yuksekgonul et al., “TextGrad: Automatic ‘Differentiation’ via Text” (2024). [arXiv](https://arxiv.org/abs/2406.07496)
10. Wang et al., “PromptAgent: Strategic Planning with Language Models Enables Expert-level Prompt Optimization” (ICLR 2024). [arXiv](https://arxiv.org/abs/2310.16427)
11. “Are Large Language Models Good Prompt Optimizers?” (2024). [arXiv](https://arxiv.org/abs/2402.02101)
12. “A Survey of Automatic Prompt Engineering: An Optimization Perspective” (2025). [arXiv](https://arxiv.org/abs/2502.11560)
13. “Towards Goal-oriented Prompt Engineering for Large Language Models: A Survey” (2024). [arXiv](https://arxiv.org/abs/2401.14043)
14. “Robust Prompt Optimization for Large Language Models Against Distribution Shifts” (EMNLP 2023). [ACL Anthology](https://doi.org/10.18653/v1/2023.emnlp-main.95)
15. “MAPO: Boosting Large Language Model Performance with Model-Adaptive Prompt Optimization” (Findings of EMNLP 2023). [ACL Anthology](https://doi.org/10.18653/v1/2023.findings-emnlp.215)
16. “Black-Box Prompt Optimization: Aligning Large Language Models without Model Training” (ACL 2024). [ACL Anthology](https://doi.org/10.18653/v1/2024.acl-long.176)
17. “Prompt Optimization with Human Feedback” (Findings of EMNLP 2026). [ACL Anthology](https://doi.org/10.18653/2026.findings-emnlp.2183)
18. “APEER: Automatic Prompt Engineering Enhances Large Language Model Reranking” (WWW 2025). [ACM](https://doi.org/10.1145/3701716.3717574)
19. “Prompt Engineering Through the Lens of Optimal Control” (Journal of Machine Learning, 2023). [Journal](https://doi.org/10.4208/jml.231023)
20. “Prompt Optimization in Large Language Models” (Mathematics, 2024). [Journal](https://doi.org/10.3390/math12060929)

### Prompt and context compression

21. Jiang et al., “LLMLingua: Compressing Prompts for Accelerated Inference of Large Language Models” (EMNLP 2023). [ACL Anthology](https://doi.org/10.18653/v1/2023.emnlp-main.825)
22. Jiang et al., “LongLLMLingua: Accelerating and Enhancing LLMs in Long Context Scenarios via Prompt Compression” (ACL 2024). [ACL Anthology](https://doi.org/10.18653/v1/2024.acl-long.91)
23. Pan et al., “LLMLingua-2: Data Distillation for Efficient and Faithful Task-Agnostic Prompt Compression” (Findings of ACL 2024). [ACL Anthology](https://doi.org/10.18653/v1/2024.findings-acl.57)
24. Xu et al., “RECOMP: Improving Retrieval-Augmented LMs with Compression and Selective Augmentation” (ICLR 2024). [arXiv](https://arxiv.org/abs/2310.04408)
25. “Compressing Context to Enhance Inference Efficiency of Large Language Models” (EMNLP 2023). [ACL Anthology](https://doi.org/10.18653/v1/2023.emnlp-main.391)
26. Mu et al., “Learning to Compress Prompts with Gist Tokens” (NeurIPS 2023). [Proceedings](https://doi.org/10.52202/075280-0848)
27. Chevalier et al., “In-Context Autoencoder for Context Compression in a Large Language Model” (2023). [arXiv](https://arxiv.org/abs/2307.06945)
28. “Prompt Compression for Large Language Models: A Survey” (2024). [arXiv](https://arxiv.org/abs/2410.12388)
29. “Prompt Compression for Large Language Models: A Survey” (NAACL 2025). [ACL Anthology](https://doi.org/10.18653/v1/2025.naacl-long.368)
30. “Fundamental Limits of Prompt Compression: A Rate-Distortion Framework for Black-Box Language Models” (NeurIPS 2024). [Proceedings](https://doi.org/10.52202/079017-3009)
31. “TACO-RL: Task Aware Prompt Compression Optimization with Reinforcement Learning” (Findings of ACL 2025). [ACL Anthology](https://doi.org/10.18653/v1/2025.findings-acl.81)
32. “Prompt Compression with Context-Aware Sentence Encoding for Fast and Improved LLM Inference” (AAAI 2025). [AAAI](https://doi.org/10.1609/aaai.v39i23.34639)
33. “PCToolkit: A Unified Plug-and-Play Prompt Compression Toolkit of Large Language Models” (2024). [arXiv](https://arxiv.org/abs/2403.17411)
34. “An Empirical Study on Prompt Compression for Large Language Models” (2025). [arXiv](https://arxiv.org/abs/2505.00019)
35. “Understanding and Improving Information Preservation in Prompt Compression for LLMs” (2025). [arXiv](https://arxiv.org/abs/2503.19114)

### Evaluation and LLM judges

36. Zheng et al., “Judging LLM-as-a-Judge with MT-Bench and Chatbot Arena” (NeurIPS 2023). [Proceedings](https://doi.org/10.52202/075280-2020)
37. Liu et al., “G-Eval: NLG Evaluation using GPT-4 with Better Human Alignment” (EMNLP 2023). [ACL Anthology](https://doi.org/10.18653/v1/2023.emnlp-main.153)
38. Dubois et al., “AlpacaFarm: A Simulation Framework for Methods that Learn from Human Feedback” (NeurIPS 2023). [Proceedings](https://doi.org/10.52202/075280-1308)
39. Zhu et al., “JudgeLM: Fine-tuned Large Language Models are Scalable Judges” (2024). [arXiv](https://arxiv.org/abs/2310.17631)
40. Wang et al., “PandaLM: An Automatic Evaluation Benchmark for LLM Instruction Tuning Optimization” (2024). [arXiv](https://arxiv.org/abs/2306.05087)
41. Kim et al., “Prometheus 2: An Open Source Language Model Specialized in Evaluating Other Language Models” (EMNLP 2024). [ACL Anthology](https://doi.org/10.18653/v1/2024.emnlp-main.248)
42. “A Survey on LLM-as-a-Judge” (The Innovation, 2026). [Journal](https://doi.org/10.1016/j.xinn.2025.101253)
43. “Justice or Prejudice? Quantifying Biases in LLM-as-a-Judge” (ICLR 2025). [arXiv](https://arxiv.org/abs/2410.02736)
44. “Humans or LLMs as the Judge? A Study on Judgement Biases” (EMNLP 2024). [ACL Anthology](https://doi.org/10.18653/v1/2024.emnlp-main.474)
45. “Can LLMs Replace Human Evaluators? An Empirical Study of LLM-as-a-Judge in Software Engineering” (PACMSE 2025). [ACM](https://doi.org/10.1145/3728963)
46. “Limitations of the LLM-as-a-Judge Approach for Evaluating LLM Outputs in Expert Knowledge Tasks” (ACM IUI 2025). [ACM](https://doi.org/10.1145/3708359.3712091)
47. “RewardBench: Evaluating Reward Models for Language Modeling” (Findings of NAACL 2025). [ACL Anthology](https://doi.org/10.18653/v1/2025.findings-naacl.96)
48. “JudgeBoard: Benchmarking and Enhancing Small Language Models for Reasoning Evaluation” (AAAI 2026). [AAAI](https://doi.org/10.1609/aaai.v40i36.40256)
49. “SLMJury: Can Small Language Models Judge as Well as Large Ones?” (2026 preprint). [arXiv](https://arxiv.org/abs/2606.07810)
50. “Systematic Evaluation of LLM-as-a-Judge in LLM Alignment Tasks” (2024). [arXiv](https://arxiv.org/abs/2408.13006)
51. “Preference Leakage: A Contamination Problem in LLM-as-a-Judge” (2025). [arXiv](https://arxiv.org/abs/2502.01534)
52. “Can You Trick the Grader? Adversarial Persuasion of LLM Judges” (Findings of EMNLP 2025). [ACL Anthology](https://doi.org/10.18653/v1/2025.findings-emnlp.790)
53. “Quantitative LLM Judges” (2025). [arXiv](https://arxiv.org/abs/2506.02945)

### Verifiers, self-correction, and repair loops

54. “Small Language Models Need Strong Verifiers to Self-Correct Reasoning” (Findings of ACL 2024). [ACL Anthology](https://doi.org/10.18653/v1/2024.findings-acl.924)
55. “T1: Tool-integrated Verification for Test-time Compute Scaling in Small Language Models” (ICLR 2026). [arXiv](https://arxiv.org/abs/2504.04718)
56. Lightman et al., “Let's Verify Step by Step” (ICLR 2024). [arXiv](https://arxiv.org/abs/2305.20050)
57. “ProcessBench: Identifying Process Errors in Mathematical Reasoning” (ACL 2025). [ACL Anthology](https://doi.org/10.18653/v1/2025.acl-long.50)
58. “GenPRM: Scaling Test-Time Compute of Process Reward Models via Generative Reasoning” (AAAI 2026). [AAAI](https://doi.org/10.1609/aaai.v40i41.40797)
59. “Large Language Models Cannot Self-Correct Reasoning Yet” (ICLR 2024). [arXiv](https://arxiv.org/abs/2310.01798)
60. Madaan et al., “Self-Refine: Iterative Refinement with Self-Feedback” (NeurIPS 2023). [Proceedings](https://doi.org/10.52202/075280-2019)
61. Shinn et al., “Reflexion: Language Agents with Verbal Reinforcement Learning” (NeurIPS 2023). [Proceedings](https://doi.org/10.52202/075280-0377)
62. Gou et al., “CRITIC: Large Language Models Can Self-Correct with Tool-Interactive Critiquing” (ICLR 2024). [arXiv](https://arxiv.org/abs/2305.11738)
63. “Self-Rewarding Language Models” (ICML 2024). [arXiv](https://arxiv.org/abs/2401.10020)
64. Manakul et al., “SelfCheckGPT: Zero-Resource Black-Box Hallucination Detection for Generative Large Language Models” (EMNLP 2023). [ACL Anthology](https://doi.org/10.18653/v1/2023.emnlp-main.557)
65. “Self-Reflection in LLM Agents: Effects on Problem-Solving Performance” (2024). [arXiv](https://arxiv.org/abs/2405.06682)
66. “ProgCo: Program Helps Self-Correction of Large Language Models” (ACL 2025). [ACL Anthology](https://doi.org/10.18653/v1/2025.acl-short.73)
67. Bai et al., “Constitutional AI: Harmlessness from AI Feedback” (2022). [arXiv](https://arxiv.org/abs/2212.08073)
68. Wang et al., “Self-Consistency Improves Chain of Thought Reasoning in Language Models” (ICLR 2023). [arXiv](https://arxiv.org/abs/2203.11171)
69. “Small Language Models as Judges for Rubric-Based Reinforcement Learning” (Findings of EMNLP 2026). [ACL Anthology](https://doi.org/10.18653/2026.findings-emnlp.697)
70. “Hallucination Detection with Small Language Models” (IEEE ICDE Workshops 2025). [IEEE](https://doi.org/10.1109/icdew67478.2025.00033)

### Routing and cascades

71. Chen et al., “FrugalGPT: How to Use Large Language Models While Reducing Cost and Improving Performance” (TMLR 2024). [arXiv](https://arxiv.org/abs/2305.05176)
72. Ong et al., “RouteLLM: Learning to Route LLMs with Preference Data” (ICLR 2025). [arXiv](https://arxiv.org/abs/2406.18665)
73. “RouterBench: A Benchmark for Multi-LLM Routing System” (2024). [arXiv](https://arxiv.org/abs/2403.12031)
74. “Confident Adaptive Language Modeling” (NeurIPS 2022). [Proceedings](https://doi.org/10.52202/068431-1269)
75. Jiang et al., “LLM-Blender: Ensembling Large Language Models with Pairwise Ranking and Generative Fusion” (ACL 2023). [ACL Anthology](https://doi.org/10.18653/v1/2023.acl-long.792)
76. “Harnessing the Power of Multiple Minds: Lessons Learned from LLM Routing” (EMNLP Insights 2024). [ACL Anthology](https://doi.org/10.18653/v1/2024.insights-1.15)
77. “Adaptive LLM Routing under Budget Constraints” (Findings of EMNLP 2025). [ACL Anthology](https://doi.org/10.18653/v1/2025.findings-emnlp.1301)
78. “Who Pays for Efficient Inference? Confidence-Based Small-to-Large LLM Routing Across Tasks and Languages” (2026 preprint). [arXiv](https://arxiv.org/abs/2610.23249)
79. “LLM Routing as Reasoning: A MaxSAT View” (2026 preprint). [arXiv](https://arxiv.org/abs/2603.13612)
80. “CAPO: Cost-Aware Prompt Optimization” (2025). [arXiv](https://arxiv.org/abs/2504.16005)

### Agents, tools, RAG, and query rewriting

81. Yao et al., “ReAct: Synergizing Reasoning and Acting in Language Models” (ICLR 2023). [arXiv](https://arxiv.org/abs/2210.03629)
82. Schick et al., “Toolformer: Language Models Can Teach Themselves to Use Tools” (NeurIPS 2023). [Proceedings](https://doi.org/10.52202/075280-2997)
83. Qin et al., “ToolLLM: Facilitating Large Language Models to Master 16000+ Real-world APIs” (ICLR 2024). [arXiv](https://arxiv.org/abs/2307.16789)
84. Liu et al., “AgentBench: Evaluating LLMs as Agents” (ICLR 2024). [arXiv](https://arxiv.org/abs/2308.03688)
85. Hong et al., “MetaGPT: Meta Programming for a Multi-Agent Collaborative Framework” (ICLR 2024). [arXiv](https://arxiv.org/abs/2308.00352)
86. Packer et al., “MemGPT: Towards LLMs as Operating Systems” (2023). [arXiv](https://arxiv.org/abs/2310.08560)
87. Lewis et al., “Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks” (NeurIPS 2020). [arXiv](https://arxiv.org/abs/2005.11401)
88. “Retrieval-Augmented Generation for Large Language Models: A Survey” (2023). [arXiv](https://arxiv.org/abs/2312.10997)
89. Asai et al., “Self-RAG: Learning to Retrieve, Generate, and Critique through Self-Reflection” (ICLR 2024). [arXiv](https://arxiv.org/abs/2310.11511)
90. Yan et al., “Corrective Retrieval Augmented Generation” (2024). [arXiv](https://arxiv.org/abs/2401.15884)
91. Es et al., “Ragas: Automated Evaluation of Retrieval Augmented Generation” (2023). [arXiv](https://arxiv.org/abs/2309.15217)
92. “RaFe: Ranking Feedback Improves Query Rewriting for RAG” (Findings of EMNLP 2024). [ACL Anthology](https://doi.org/10.18653/v1/2024.findings-emnlp.49)
93. “Query Rewriting via LLMs” (2025). [arXiv](https://arxiv.org/abs/2502.12918)
94. “GenRewrite: Query Rewriting via Large Language Models” (2026). [ACM](https://doi.org/10.1145/3786684)
95. “MaFeRw: Query Rewriting with Multi-Aspect Feedbacks for Retrieval-Augmented Large Language Models” (AAAI 2025). [AAAI](https://doi.org/10.1609/aaai.v39i24.34732)
96. “Context Aware Query Rewriting for Text Rankers using LLM” (2023). [arXiv](https://arxiv.org/abs/2308.16753)

### Small-model reports and capacity evidence

97. “Qwen3 Technical Report” (2025). [arXiv](https://arxiv.org/abs/2505.09388)
98. “Qwen2.5 Technical Report” (2024). [arXiv](https://arxiv.org/abs/2412.15115)
99. “Qwen Technical Report” (2023). [arXiv](https://arxiv.org/abs/2309.16609)
100. Abdin et al., “Phi-3 Technical Report: A Highly Capable Language Model Locally on Your Phone” (2024). [arXiv](https://arxiv.org/abs/2404.14219)
101. “A Survey on Small Language Models” (RANLP 2025). [Proceedings](https://doi.org/10.26615/978-954-452-098-4-093)
102. “TinyGSM: Achieving >80% on GSM8K with Small Language Models” (2023). [arXiv](https://arxiv.org/abs/2312.09241)
103. “LLM Prompt Duel Optimizer: Efficient Label-Free Prompt Optimization” (2025 preprint). [arXiv](https://arxiv.org/abs/2510.13907)

### Implementation repositories

104. Meta Prompt Ops. [GitHub](https://github.com/meta-llama/prompt-ops)
105. Awesome LLM Prompt Optimization. [GitHub](https://github.com/jxzhangjhu/Awesome-LLM-Prompt-Optimization)
106. PromptAgent reference implementation. [GitHub](https://github.com/maitrix-org/PromptAgent)
107. DSPy. [GitHub](https://github.com/stanfordnlp/dspy)
108. TextGrad. [GitHub](https://github.com/zou-group/textgrad)
109. Microsoft LLMLingua. [GitHub](https://github.com/microsoft/LLMLingua)
110. PromptBench (archived Microsoft repository). [GitHub](https://github.com/microsoftarchive/promptbench)
111. Self-Refine implementation. [GitHub](https://github.com/madaan/self-refine)
112. Reflexion implementation. [GitHub](https://github.com/noahshinn/reflexion)
113. RouteLLM. [GitHub](https://github.com/lm-sys/RouteLLM)
114. LLM-Blender. [GitHub](https://github.com/yuchenlin/LLM-Blender)
115. Prometheus evaluator. [GitHub](https://github.com/prometheus-eval/prometheus)
116. JudgeLM. [GitHub](https://github.com/baaivision/JudgeLM)
117. OpenAI Evals. [GitHub](https://github.com/openai/evals)
118. OpenAI Simple Evals. [GitHub](https://github.com/openai/simple-evals)
119. HELM. [GitHub](https://github.com/stanford-crfm/helm)
120. EleutherAI LM Evaluation Harness. [GitHub](https://github.com/EleutherAI/lm-evaluation-harness)
121. Promptfoo. [GitHub](https://github.com/promptfoo/promptfoo)
122. Ragas. [GitHub](https://github.com/vibrantlabsai/ragas)
123. DeepEval. [GitHub](https://github.com/confident-ai/deepeval)
124. Arize Phoenix. [GitHub](https://github.com/Arize-ai/phoenix)
125. AgentBench. [GitHub](https://github.com/THUDM/AgentBench)
126. Gorilla tool-use models and evaluation. [GitHub](https://github.com/ShishirPatil/gorilla)
127. Qwen3 model family. [GitHub](https://github.com/QwenLM/Qwen3)
128. LiteLLM routing and gateway. [GitHub](https://github.com/BerriAI/litellm)
