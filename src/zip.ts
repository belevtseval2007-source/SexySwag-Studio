// src/zip.ts
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';

/**
 * Упаковывает строку JSON в ZIP-архив.
 * @param json Строка JSON (проект со всеми сэмплами).
 * @returns Uint8Array с бинарными данными ZIP-архива.
 */
export function packProjectToZip(json: string): Uint8Array {
  // Преобразуем строку в байты UTF-8
  const bytes = strToU8(json);
  
  // Сжимаем в ZIP (файл внутри будет называться project.json)
  const zipped = zipSync({
    'project.json': bytes,
  });

  return zipped;
}

/**
 * Распаковывает ZIP-архив и возвращает строку JSON.
 * @param buffer Бинарные данные ZIP-архива.
 * @returns Строка JSON или null, если файл поврежден.
 */
export function unpackProjectFromZip(buffer: ArrayBuffer): string | null {
  try {
    const uint8 = new Uint8Array(buffer);
    const unzipped = unzipSync(uint8);
    
    // Ищем внутри архива файл project.json
    const projectFile = unzipped['project.json'];
    if (!projectFile) {
      console.error('В архиве не найден project.json');
      return null;
    }

    // Преобразуем байты обратно в строку UTF-8
    return strFromU8(projectFile);
  } catch (error) {
    console.error('Ошибка распаковки ZIP:', error);
    return null;
  }
}