<div align="center">
  <img src="images/logo.png" alt="AI PR Reviewer Logo" width="160" height="160" />
  <h1>AI Pull Request Reviewer for Azure DevOps</h1>
  <p><b>Intelligent, autonomous AI agent task for deep, multi-level Pull Request code reviews.</b></p>
</div>

<br/>

Instead of naively inspecting unified git diffs in isolation, this extension equips an AI agent with an interactive inspection harness. The agent can:
- List modified files, change types, and addition/deletion metrics.
- Retrieve unified diffs for the entire PR or specific files.
- Inspect complete or partial file contents with 1-indexed line numbers and pagination.
- Check file metadata (file size, total line counts, binary file detection).
- Explore repository directory layout and project context.
- Trace git commit history and inspect file contents at specific revisions or base branches.
- Add structured comments at three granular levels: **Pull Request level** (executive summary & verdict), **File level** (architectural or file-wide notes), and **Line level** (exact lines with bug descriptions and fixes).
- Fall back gracefully to file comments if Azure DevOps rejects line coordinates.
- Clean up previous review comments from earlier pipeline runs.

---

## Supported AI Providers

1. **Ollama**: Self-hosted local or remote LLMs (e.g., `qwen2.5-coder`, `llama3.1`, `deepseek-r1`).
2. **Azure OpenAI**: Enterprise Azure OpenAI service instances.
3. **OpenAI**: Direct OpenAI API models (e.g., `gpt-4o`, `gpt-4o-mini`, `o3-mini`).
4. **Custom**: Any OpenAI-compatible tool-calling endpoint.

---

## Pipeline Setup

### 1. Repository Permissions
Ensure the Build Service has permission to contribute to pull requests:
1. Navigate to **Project Settings** > **Repositories** > your repository.
2. Under **Permissions**, select the **[Project] Build Service** account.
3. Set **Contribute to pull requests** to **Allow**.

### 2. Access Token in Pipeline

In your YAML pipeline, enable `persistCredentials` on checkout:

```yaml
steps:
  - checkout: self
    persistCredentials: true
```

---

## Example Pipeline Configurations

### Ollama (Self-Hosted)
```yaml
- task: OpenAIPullRequestReview@1
  inputs:
    provider: 'Ollama'
    ollamaEndpoint: 'http://my-gpu-server:11434'
    ollamaModel: 'qwen2.5-coder:latest'
    max_iterations: 25
    fail_on_issues: false
```

### Azure OpenAI
```yaml
- task: OpenAIPullRequestReview@1
  inputs:
    provider: 'AzureOpenAI'
    azureEndpoint: 'https://my-resource.openai.azure.com'
    azureApiKey: $(AZURE_OPENAI_KEY)
    azureDeploymentName: 'gpt-4o'
    azureApiVersion: '2024-08-01-preview'
    max_iterations: 25
```

### OpenAI
```yaml
- task: OpenAIPullRequestReview@1
  inputs:
    provider: 'OpenAI'
    openaiApiKey: $(OPENAI_API_KEY)
    openaiModel: 'gpt-4o-mini'
    max_iterations: 25
```

---

## Available Task Inputs

| Input | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `provider` | pickList | `OpenAI` | AI provider backend (`OpenAI`, `AzureOpenAI`, `Ollama`, `Custom`) |
| `openaiApiKey` | string | `""` | API key for OpenAI |
| `openaiModel` | string | `gpt-4o-mini` | Model name for OpenAI |
| `azureEndpoint` | string | `""` | Resource endpoint URL for Azure OpenAI |
| `azureApiKey` | string | `""` | API key for Azure OpenAI |
| `azureDeploymentName`| string | `""` | Deployment name configured in Azure AI Studio |
| `ollamaEndpoint` | string | `http://localhost:11434`| Host endpoint of your Ollama server |
| `ollamaModel` | string | `qwen2.5-coder:latest` | Ollama model tag |
| `max_iterations` | int | `25` | Maximum agent turns before concluding review |
| `max_file_read_lines`| int | `500`| Safety ceiling for lines returned in a single `read_file` call |
| `fail_on_issues` | boolean | `false` | If true, fails pipeline build if critical bugs are discovered |
| `instructions` | multiLine | *(guidelines)* | Custom instructions, code guidelines, or focus areas |
| `debug_log` | boolean | `false` | Enable verbose debugging logs in pipeline execution |

---

## License
[MIT](LICENSE)
