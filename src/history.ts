// src/history.ts
import type { Project } from './types';

export class HistoryManager {
  private undoStack: Project[] = [];
  private redoStack: Project[] = [];
  private maxHistory = 50; // Максимум шагов в истории
  private isEnabled = true;

  /** Сохраняет текущее состояние перед изменением */
  push(project: Project): void {
    if (!this.isEnabled) return;
    
    // Делаем глубокую копию проекта
    const snapshot = structuredClone(project);
    this.undoStack.push(snapshot);
    
    if (this.undoStack.length > this.maxHistory) {
      this.undoStack.shift(); // Удаляем самое старое
    }
    this.redoStack = []; // При новом действии очищаем Redo
  }

  /** Возвращает предыдущее состояние (Undo) */
  undo(currentProject: Project): Project | null {
    const previous = this.undoStack.pop();
    if (!previous) return null;

    // Текущее состояние кидаем в Redo (глубокая копия)
    this.redoStack.push(structuredClone(currentProject));
    return previous;
  }

  /** Возвращает отмененное состояние (Redo) */
  redo(currentProject: Project): Project | null {
    const next = this.redoStack.pop();
    if (!next) return null;

    // Текущее состояние кидаем обратно в Undo
    this.undoStack.push(structuredClone(currentProject));
    return next;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }

  /** Временно отключает запись истории (нужно для самих Undo/Redo) */
  setEnabled(enabled: boolean): void {
    this.isEnabled = enabled;
  }
}

export const history = new HistoryManager();