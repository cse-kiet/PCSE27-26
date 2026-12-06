# Contributing to Entropy Chaos

Thank you for your interest in contributing! This document outlines the process for contributing to this project.

## Code of Conduct

By participating in this project, you agree to abide by our Code of Conduct. Please be respectful and constructive in all interactions.

## How to Contribute

### Reporting Bugs

1. Check if the bug has already been reported in [Issues](https://github.com/soul-abhi/entropy_chaos/issues).
2. If not, create a new issue with:
   - A clear, descriptive title
   - Steps to reproduce the bug
   - Expected vs actual behavior
   - Environment details (OS, Node.js version, Kubernetes version)
   - Relevant logs or error messages

### Suggesting Features

1. Check existing issues and the [task.md](doc/task.md) for planned work.
2. Create a new issue with the "enhancement" label describing:
   - The problem you're trying to solve
   - Your proposed solution
   - Any alternatives considered
   - Impact on existing functionality

### Pull Requests

1. Fork the repository and create a feature branch from `main`.
2. Make your changes with:
   - Clear, focused commits
   - Tests for new functionality
   - Updated documentation
3. Run the test suite: `cd risk-engine && npm test` and `cd loadgen && npm test`
4. Ensure all CI checks pass.
5. Submit a PR with a clear description of changes.

## Development Setup

### Prerequisites

- Node.js 20 LTS
- Docker
- kubectl
- Minikube (for local Kubernetes testing)

### Running Tests

```bash
# Risk engine tests
cd risk-engine && npm test

# Load generator tests
cd loadgen && npm test
```

### Building Images

```bash
# From repository root
eval "$(minikube -p minikube docker-env --shell bash)"
docker build -t adaptive-chaos-service-a:local ./service-a
docker build -t adaptive-chaos-service-b:local ./service-b
docker build -t adaptive-chaos-risk-engine:local ./risk-engine
docker build -t adaptive-chaos-loadgen:local ./loadgen
```

## Code Style

- Use ES modules or CommonJS consistently within each module
- Follow existing patterns in the codebase
- Add JSDoc comments for exported functions
- Keep functions small and focused
- Prefer async/await over callbacks

## Safety Considerations

This project performs destructive operations (pod deletion) in Kubernetes. All changes must:

1. Maintain or improve safety guarantees
2. Never bypass the Safety Controller
3. Keep fail-closed behavior as default
4. Add tests for new safety invariants

## Documentation

Update relevant documentation with your changes:
- `README.md` for user-facing changes
- `doc/description.md` for architectural changes
- `CHANGELOG.md` for all notable changes
- Code comments for complex logic

## Review Process

All PRs require at least one review from a maintainer. Reviews focus on:
- Correctness and safety
- Test coverage
- Code clarity
- Documentation completeness

## License

By contributing, you agree that your contributions will be licensed under the MIT License.