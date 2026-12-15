from pathlib import Path

import parello.core.env as env


def test_project_env_is_found_when_launched_outside_source_checkout(tmp_path, monkeypatch):
    project = tmp_path / "project"
    package = project / "backend" / "parello"
    module_path = package / "core" / "env.py"
    module_path.parent.mkdir(parents=True)
    (project / "pyproject.toml").touch()
    (package / "__init__.py").touch()
    (project / ".env").write_text("HF_TOKEN=project-token\n", encoding="utf-8")

    launch_directory = tmp_path / "finder-launch-directory"
    launch_directory.mkdir()
    home_directory = tmp_path / "home"
    home_directory.mkdir()

    monkeypatch.setattr(env, "__file__", str(module_path))
    monkeypatch.setattr(Path, "cwd", lambda: launch_directory)
    monkeypatch.setattr(Path, "home", lambda: home_directory)
    monkeypatch.delenv("HF_TOKEN", raising=False)

    assert env.read_env_var(("HF_TOKEN",), env.default_env_files()) == "project-token"


def test_launch_directory_env_takes_precedence_over_source_checkout(tmp_path, monkeypatch):
    project = tmp_path / "project"
    package = project / "backend" / "parello"
    module_path = package / "core" / "env.py"
    module_path.parent.mkdir(parents=True)
    (project / "pyproject.toml").touch()
    (package / "__init__.py").touch()
    (project / ".env").write_text("HF_TOKEN=project-token\n", encoding="utf-8")

    launch_directory = tmp_path / "finder-launch-directory"
    launch_directory.mkdir()
    (launch_directory / ".env").write_text("HF_TOKEN=launch-token\n", encoding="utf-8")
    home_directory = tmp_path / "home"
    home_directory.mkdir()

    monkeypatch.setattr(env, "__file__", str(module_path))
    monkeypatch.setattr(Path, "cwd", lambda: launch_directory)
    monkeypatch.setattr(Path, "home", lambda: home_directory)
    monkeypatch.delenv("HF_TOKEN", raising=False)

    assert env.read_env_var(("HF_TOKEN",), env.default_env_files()) == "launch-token"


def test_project_file_precedence_applies_across_token_aliases(tmp_path, monkeypatch):
    project = tmp_path / "project"
    package = project / "backend" / "parello"
    module_path = package / "core" / "env.py"
    module_path.parent.mkdir(parents=True)
    (project / "pyproject.toml").touch()
    (package / "__init__.py").touch()
    (project / ".env").write_text("HUGGINGFACE_TOKEN=project-token\n", encoding="utf-8")

    launch_directory = tmp_path / "finder-launch-directory"
    launch_directory.mkdir()
    home_directory = tmp_path / "home"
    user_config = home_directory / ".parello"
    user_config.mkdir(parents=True)
    (user_config / ".env").write_text("HF_TOKEN=user-token\n", encoding="utf-8")

    monkeypatch.setattr(env, "__file__", str(module_path))
    monkeypatch.setattr(Path, "cwd", lambda: launch_directory)
    monkeypatch.setattr(Path, "home", lambda: home_directory)
    monkeypatch.delenv("HF_TOKEN", raising=False)
    monkeypatch.delenv("HUGGINGFACE_TOKEN", raising=False)
    monkeypatch.delenv("HUGGING_FACE_HUB_TOKEN", raising=False)

    assert env.read_env_var(
        ("HF_TOKEN", "HUGGINGFACE_TOKEN", "HUGGING_FACE_HUB_TOKEN"),
        env.default_env_files(),
    ) == "project-token"


def test_environment_alias_overrides_file_alias(tmp_path, monkeypatch):
    project_env = tmp_path / ".env"
    project_env.write_text("HF_TOKEN=file-token\n", encoding="utf-8")

    monkeypatch.delenv("HF_TOKEN", raising=False)
    monkeypatch.setenv("HUGGINGFACE_TOKEN", "environment-token")
    monkeypatch.delenv("HUGGING_FACE_HUB_TOKEN", raising=False)

    assert env.read_env_var(
        ("HF_TOKEN", "HUGGINGFACE_TOKEN", "HUGGING_FACE_HUB_TOKEN"),
        (project_env,),
    ) == "environment-token"


def test_bundled_source_preserves_installed_editable_configuration(tmp_path, monkeypatch):
    import json
    from types import SimpleNamespace
    project = tmp_path / "editable project"
    project.mkdir()
    (project / "pyproject.toml").touch()
    (project / ".env").write_text("HF_TOKEN=fixture-token\n")
    bundle_module = tmp_path / "Parello.app/Contents/Resources/backend/parello/core/env.py"
    monkeypatch.setattr(env, "__file__", str(bundle_module))
    monkeypatch.setattr(env, "distribution", lambda _name: SimpleNamespace(
        read_text=lambda _file: json.dumps({"url": project.as_uri(), "dir_info": {"editable": True}})
    ))
    monkeypatch.setattr(Path, "cwd", lambda: tmp_path)
    monkeypatch.setattr(Path, "home", lambda: tmp_path / "home")
    monkeypatch.delenv("HF_TOKEN", raising=False)
    assert env.read_env_var(("HF_TOKEN",), env.default_env_files()) == "fixture-token"


def test_default_state_root_is_parello(monkeypatch, tmp_path):
    from parello.cli.desktop import default_state_root

    monkeypatch.setenv("HOME", str(tmp_path))
    assert default_state_root() == tmp_path / "Library" / "Application Support" / "Parello"
