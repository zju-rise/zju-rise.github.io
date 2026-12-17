---
purpose: "Research overview, topics, and system-level perspective for embodied AI security."
maintain: "Edit the overview and topics in frontmatter and related work in the Markdown body. Link published papers using the embodied-ai-security direction ID."
sample: false
draft: false
placeholder: false
title: "Embodied AI Security"
order: 1
overview: >-
  Embodied AI security examines intelligent systems that perceive, make
  decisions, and act in the physical world. The focus spans adversarial threats
  to perception, language-guided planning, and robotic control, with attention
  to how digital vulnerabilities can lead to unsafe physical behavior.
topics:
  - "Adversarial perception: evaluating the effects of manipulated visual inputs, sensor signals, and environmental cues on scene understanding and action selection."
  - "Vision-language-action model security: examining how adversarial observations and instructions influence robotic planning and execution."
  - "Secure control and physical interaction: investigating how compromised decisions propagate to robot motion, manipulation, and interactions with people or objects."
  - "Simulation and real-world evaluation: assessing attack transfer, defense robustness, and safety constraints across changing environments and operating conditions."
pipeline: >-
  Sensing → Perception → Planning → Control → Physical interaction.
  Security analysis follows the full feedback loop between intelligent systems
  and the surrounding environment.
perspective: >-
  Evaluation connects attack conditions with task performance and physical
  consequences. The goal is robust, secure operation that respects safety
  constraints under adversarial interference and environmental uncertainty.
---

**Seeing through the Mask: Diagnosing and Defending against Image-Induced Jailbreaks in Vision-Language Models**

Yiting Chen, Naen Xu, Chunyi Zhou, Tianyu Du, Yangyang Wu, Binbin Zhao, Boyu Xu, Jinbao Li, and Shouling Ji. [Accepted at AAAI 2027](https://nesa.zju.edu.cn/webpage/news.html).

This work examines the security of visual inputs to vision-language models, a concern for the perception stage of embodied AI systems.
